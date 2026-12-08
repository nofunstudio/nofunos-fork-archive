import {
  CommandId,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
// @effect-diagnostics-next-line nodeBuiltinImport:off - atomic local marker write with O_NOFOLLOW + fsync.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - queue file boundary resolution.
import * as NodePath from "node:path";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";

export class TerminalStatusNotifyError extends Schema.TaggedError<TerminalStatusNotifyError>()(
  "TerminalStatusNotifyError",
  {
    queueFile: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const STATUS_QUEUE_FILE_ENV = "T3CODE_STATUS_QUEUE_FILE";
export const STATUS_QUEUE_EXCLUDE_RE_ENV = "T3CODE_STATUS_QUEUE_EXCLUDE_RE";

export type TerminalStatusKind = "completed" | "failed" | "cancelled" | "interrupted" | "settled";

const TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export interface TerminalStatusQueueConfig {
  readonly queueFile: string;
  readonly excludeRegex: RegExp | null;
  readonly invalidExcludePattern: boolean;
}

export interface TerminalStatusScopeFields {
  readonly threadId: string;
  readonly threadTitle?: string | null;
  readonly projectId?: string | null;
  readonly projectTitle?: string | null;
  readonly workspaceRoot?: string | null;
  readonly worktreePath?: string | null;
  readonly providerInstanceId?: string | null;
}

export interface TerminalStatusMarker {
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly status: TerminalStatusKind;
  readonly completedAt: string;
  readonly excerpt: "";
}

export function readTerminalStatusQueueConfig(
  env: NodeJS.ProcessEnv = process.env,
): TerminalStatusQueueConfig | null {
  const rawFile = env[STATUS_QUEUE_FILE_ENV]?.trim() ?? "";
  if (!rawFile || !NodePath.isAbsolute(rawFile)) {
    return null;
  }
  const rawExclude = env[STATUS_QUEUE_EXCLUDE_RE_ENV]?.trim() ?? "";
  if (!rawExclude) {
    return { queueFile: rawFile, excludeRegex: null, invalidExcludePattern: false };
  }
  try {
    return {
      queueFile: rawFile,
      excludeRegex: new RegExp(rawExclude, "i"),
      invalidExcludePattern: false,
    };
  } catch {
    return { queueFile: rawFile, excludeRegex: null, invalidExcludePattern: true };
  }
}

export function isTerminalStatusExcluded(
  config: TerminalStatusQueueConfig,
  fields: TerminalStatusScopeFields,
): boolean {
  if (config.invalidExcludePattern) {
    return true;
  }
  if (config.excludeRegex === null) {
    return false;
  }
  const values = [
    fields.threadId,
    fields.threadTitle,
    fields.projectId,
    fields.projectTitle,
    fields.workspaceRoot,
    fields.worktreePath,
    fields.providerInstanceId,
  ];
  return values.some(
    (value) => typeof value === "string" && value.length > 0 && config.excludeRegex!.test(value),
  );
}

interface ExtractedTerminalTransition {
  readonly effectId: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly status: TerminalStatusKind;
  readonly runId?: RunId;
  readonly completedAt: string;
  readonly hintFields: Partial<TerminalStatusScopeFields>;
}

export function extractTerminalStatusTransitions(
  storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
): ReadonlyArray<ExtractedTerminalTransition> {
  const transitions: Array<ExtractedTerminalTransition> = [];
  for (const stored of storedEvents) {
    const { event } = stored;
    if (event.type === "run.updated") {
      const run = event.payload;
      if (!TERMINAL_RUN_STATUSES.has(run.status) || run.completedAt === null) {
        continue;
      }
      const status = run.status as Exclude<TerminalStatusKind, "settled">;
      const completedAt = DateTime.formatIso(run.completedAt);
      transitions.push({
        effectId: `effect:terminal-status:${event.threadId}:run:${run.id}:${status}`,
        commandId: stored.commandId ?? CommandId.make(`command:terminal-status:${stored.sequence}`),
        threadId: event.threadId,
        status,
        runId: run.id,
        completedAt,
        hintFields: {
          providerInstanceId: run.providerInstanceId,
        },
      });
      continue;
    }
    if (event.type === "thread.settled") {
      const thread = event.payload;
      if (thread.settledAt === null) {
        continue;
      }
      const completedAt = DateTime.formatIso(thread.settledAt);
      transitions.push({
        effectId: `effect:terminal-status:${event.threadId}:settled:${completedAt}`,
        commandId: stored.commandId ?? CommandId.make(`command:terminal-status:${stored.sequence}`),
        threadId: event.threadId,
        status: "settled",
        completedAt,
        hintFields: {
          threadTitle: thread.title,
          projectId: thread.projectId,
          worktreePath: thread.worktreePath,
          providerInstanceId: thread.providerInstanceId,
        },
      });
    }
  }
  return transitions;
}

interface ThreadScopeRow {
  readonly thread_title: string | null;
  readonly project_id: string | null;
  readonly default_provider: string | null;
  readonly worktree_path: string | null;
  readonly project_title: string | null;
  readonly workspace_root: string | null;
}

/**
 * Pure SQLite-only outbox preparation inside EventSink's write transaction.
 * Does zero filesystem or network I/O and returns [] immediately when unconfigured.
 */
export const prepareTerminalStatusEffects = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const config = readTerminalStatusQueueConfig(env);
  if (config === null || config.invalidExcludePattern) {
    return [] as ReadonlyArray<PendingOrchestrationEffectV2>;
  }
  const transitions = extractTerminalStatusTransitions(storedEvents);
  if (transitions.length === 0) {
    return [] as ReadonlyArray<PendingOrchestrationEffectV2>;
  }

  const scopeCache = new Map<ThreadId, ThreadScopeRow | null>();
  const effects: Array<PendingOrchestrationEffectV2> = [];
  for (const item of transitions) {
    let row = scopeCache.get(item.threadId);
    if (row === undefined) {
      const rows = yield* sql<ThreadScopeRow>`
        SELECT
          t.title AS thread_title,
          t.project_id AS project_id,
          t.default_provider AS default_provider,
          json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
          p.title AS project_title,
          p.workspace_root AS workspace_root
        FROM orchestration_v2_projection_threads t
        LEFT JOIN projection_projects p
          ON p.project_id = t.project_id
        WHERE t.thread_id = ${item.threadId}
        LIMIT 1
      `;
      row = rows[0] ?? null;
      scopeCache.set(item.threadId, row);
    }

    const excluded = isTerminalStatusExcluded(config, {
      threadId: item.threadId,
      threadTitle: item.hintFields.threadTitle ?? row?.thread_title ?? null,
      projectId: item.hintFields.projectId ?? row?.project_id ?? null,
      projectTitle: row?.project_title ?? null,
      workspaceRoot: row?.workspace_root ?? null,
      worktreePath: item.hintFields.worktreePath ?? row?.worktree_path ?? null,
      providerInstanceId: item.hintFields.providerInstanceId ?? row?.default_provider ?? null,
    });
    if (excluded) {
      continue;
    }

    effects.push({
      id: item.effectId,
      commandId: item.commandId,
      threadId: item.threadId,
      request: {
        type: "terminal-status.notify",
        status: item.status,
        ...(item.runId === undefined ? {} : { runId: item.runId }),
        completedAt: item.completedAt,
      },
    });
  }
  return effects as ReadonlyArray<PendingOrchestrationEffectV2>;
});

/**
 * Atomically writes one marker file into the configured QueueDirectories target
 * via a unique O_NOFOLLOW sibling temp file in stateDir (outside queueDir) + fsync + rename.
 * Executed asynchronously by EffectWorker strictly outside EventSink's publishLane.
 */
export function writeTerminalStatusMarkerFile(
  queueFile: string,
  marker: TerminalStatusMarker,
): void {
  const queueDir = NodePath.dirname(queueFile);
  const stateDir = NodePath.dirname(queueDir);
  if (queueDir === stateDir) {
    throw new Error(`Refusing root-level queue file without distinct state dir: ${queueFile}`);
  }

  const stateStat = NodeFS.lstatSync(stateDir);
  if (stateStat.isSymbolicLink() || !stateStat.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink state dir: ${stateDir}`);
  }
  const queueStat = NodeFS.lstatSync(queueDir);
  if (queueStat.isSymbolicLink() || !queueStat.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink queue dir: ${queueDir}`);
  }
  if (NodePath.dirname(NodeFS.realpathSync(queueDir)) !== NodeFS.realpathSync(stateDir)) {
    throw new Error(`Queue dir escapes state dir boundary: ${queueDir}`);
  }
  try {
    const existing = NodeFS.lstatSync(queueFile);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing symlink or non-regular queue file: ${queueFile}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }

  const tmpFile = NodePath.join(
    stateDir,
    `.t3-status-notify.${process.pid}.${process.hrtime.bigint()}.tmp`,
  );
  const payload = JSON.stringify(marker) + "\n";
  const openFlags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_CREAT |
    NodeFS.constants.O_EXCL |
    (NodeFS.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(tmpFile, openFlags, 0o600);
    NodeFS.writeFileSync(fd, payload, "utf8");
    NodeFS.fsyncSync(fd);
    NodeFS.closeSync(fd);
    fd = undefined;
    NodeFS.renameSync(tmpFile, queueFile);
  } catch (error) {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // ignore close cleanup failure
      }
    }
    try {
      NodeFS.unlinkSync(tmpFile);
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

export const deliverTerminalStatusNotification = Effect.fn(
  "orchestrationV2.TerminalStatusNotifier.deliver",
)(function* (
  input: {
    readonly threadId: ThreadId;
    readonly runId?: RunId;
    readonly status: TerminalStatusKind;
    readonly completedAt: string;
    readonly scopeFields?: Omit<TerminalStatusScopeFields, "threadId">;
  },
  env: NodeJS.ProcessEnv = process.env,
) {
  const config = readTerminalStatusQueueConfig(env);
  if (config === null) {
    return;
  }
  if (isTerminalStatusExcluded(config, { threadId: input.threadId, ...input.scopeFields })) {
    return;
  }
  const marker: TerminalStatusMarker = {
    threadId: input.threadId,
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    status: input.status,
    completedAt: input.completedAt,
    excerpt: "",
  };
  yield* Effect.try({
    try: () => writeTerminalStatusMarkerFile(config.queueFile, marker),
    catch: (cause) => new TerminalStatusNotifyError({ queueFile: config.queueFile, cause }),
  });
});
