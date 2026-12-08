import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
// @effect-diagnostics-next-line nodeBuiltinImport:off - isolated temp directory assertions.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - isolated temp directory assertions.
import * as NodePath from "node:path";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  STATUS_QUEUE_EXCLUDE_RE_ENV,
  STATUS_QUEUE_FILE_ENV,
  deliverTerminalStatusNotification,
  writeTerminalStatusMarkerFile,
} from "./TerminalStatusNotifier.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer, EffectOutbox.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
);

function makeThread(
  threadId: ThreadId,
  projectId: ProjectId,
  title: string,
  now: DateTime.Utc,
  providerInstanceId = ProviderInstanceId.make("codex"),
): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId,
    title,
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
}

function makeRun(
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
  now: DateTime.Utc,
  providerInstanceId = ProviderInstanceId.make("codex"),
): OrchestrationV2Run {
  return {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(`msg-${runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function applyEnvOverrides(
  overrides: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const prior: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    prior[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return prior;
}

function restoreEnvOverrides(prior: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(prior)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function withEnv<A, E, R>(
  overrides: Record<string, string | undefined>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => applyEnvOverrides(overrides)),
    () => effect,
    (prior) => Effect.sync(() => restoreEnvOverrides(prior)),
  );
}

it.effect("enqueues nothing when T3CODE_STATUS_QUEUE_FILE is unset", () =>
  withEnv(
    { [STATUS_QUEUE_FILE_ENV]: undefined, [STATUS_QUEUE_EXCLUDE_RE_ENV]: undefined },
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("t-disabled");
      const runId = RunId.make("run-1");
      yield* sink.write({
        events: [
          {
            id: EventId.make("e1"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: makeThread(threadId, ProjectId.make("p1"), "Regular thread", now),
          },
          {
            id: EventId.make("e2"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: makeRun(threadId, runId, "completed", now),
          },
        ],
      });
      const effect = yield* outbox.get(`effect:terminal-status:${threadId}:run:${runId}:completed`);
      assert.isTrue(Option.isNone(effect));
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "enqueues idempotent crash-safe outbox effect on commit, delivers atomic marker, and survives process loss",
  () =>
    Effect.gen(function* () {
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-status-notify-"));
      const stateDir = NodePath.join(tempRoot, "state");
      const queueDir = NodePath.join(stateDir, "queue");
      const queueFile = NodePath.join(queueDir, "headless");
      NodeFS.mkdirSync(queueDir, { recursive: true, mode: 0o700 });

      try {
        yield* withEnv(
          { [STATUS_QUEUE_FILE_ENV]: queueFile, [STATUS_QUEUE_EXCLUDE_RE_ENV]: "excluded-scope" },
          Effect.gen(function* () {
            const sink = yield* EventSink.EventSinkV2;
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            const sql = yield* SqlClient.SqlClient;
            const now = yield* DateTime.now;
            const nowIso = DateTime.formatIso(now);

            const allowedProject = ProjectId.make("proj-allowed");
            const excludedProject = ProjectId.make("proj-excluded");
            yield* sql`
              INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES
                (${allowedProject}, 'Allowed Project', '/workspaces/allowed', '[]', ${nowIso}, ${nowIso}),
                (${excludedProject}, 'Excluded Workspace', '/workspaces/excluded-scope', '[]', ${nowIso}, ${nowIso})
            `;

            const allowedThread = ThreadId.make("t-allowed");
            const excludedThread = ThreadId.make("t-excluded");
            const runId = RunId.make("run-42");

            yield* sink.write({
              commandId: CommandId.make("cmd-complete-1"),
              events: [
                {
                  id: EventId.make("e-t-ok"),
                  type: "thread.created",
                  threadId: allowedThread,
                  occurredAt: now,
                  payload: makeThread(allowedThread, allowedProject, "Normal task", now),
                },
                {
                  id: EventId.make("e-t-ex"),
                  type: "thread.created",
                  threadId: excludedThread,
                  occurredAt: now,
                  payload: makeThread(excludedThread, excludedProject, "Private task", now),
                },
                {
                  id: EventId.make("e-r-ok"),
                  type: "run.updated",
                  threadId: allowedThread,
                  occurredAt: now,
                  payload: makeRun(allowedThread, runId, "completed", now),
                },
                {
                  id: EventId.make("e-r-ex"),
                  type: "run.updated",
                  threadId: excludedThread,
                  occurredAt: now,
                  payload: makeRun(excludedThread, RunId.make("run-ex"), "completed", now),
                },
              ],
            });

            // No file I/O happened inside EventSink / publishLane.
            assert.isFalse(NodeFS.existsSync(queueFile));

            // Excluded workspace project must never enqueue.
            const excludedEffect = yield* outbox.get(
              `effect:terminal-status:${excludedThread}:run:run-ex:completed`,
            );
            assert.isTrue(Option.isNone(excludedEffect));

            // Allowed thread enqueued exactly once and is replay-safe after process loss.
            const effectId = `effect:terminal-status:${allowedThread}:run:${runId}:completed`;
            const queued = Option.getOrThrow(yield* outbox.get(effectId));
            assert.strictEqual(queued.status, "pending");

            // Simulate claiming then process crash before completion -> reconcileAfterProcessLoss requeues.
            const claimed = Option.getOrThrow(
              yield* outbox.claimNext({ workerId: "crashed-worker" }),
            );
            assert.strictEqual(claimed.id, effectId);
            const reconciled = yield* outbox.reconcileAfterProcessLoss;
            assert.strictEqual(reconciled.requeued, 1);
            assert.strictEqual(reconciled.cancelled, 0);

            // Re-writing the same terminal run does not duplicate the outbox row.
            yield* sink.write({
              events: [
                {
                  id: EventId.make("e-r-ok-dup"),
                  type: "run.updated",
                  threadId: allowedThread,
                  occurredAt: now,
                  payload: makeRun(allowedThread, runId, "completed", now),
                },
              ],
            });

            // Worker claims and delivers atomically outside publishLane.
            const workerLayer = EffectWorker.layerWithOptions({ workerId: "live-worker" }).pipe(
              Layer.provide(
                Layer.merge(
                  Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
                  Layer.succeed(
                    EffectWorker.OrchestrationEffectExecutorV2,
                    EffectWorker.OrchestrationEffectExecutorV2.of({
                      execute: (effect) =>
                        effect.request.type === "terminal-status.notify"
                          ? deliverTerminalStatusNotification({
                              threadId: effect.threadId,
                              ...(effect.request.runId === undefined
                                ? {}
                                : { runId: effect.request.runId }),
                              status: effect.request.status,
                              completedAt: effect.request.completedAt,
                            }).pipe(
                              Effect.mapError(
                                (cause) =>
                                  new EffectWorker.OrchestrationEffectExecutionError({
                                    effectId: effect.id,
                                    effectType: effect.request.type,
                                    cause,
                                  }),
                              ),
                            )
                          : Effect.void,
                    }),
                  ),
                ),
              ),
            );
            const drained = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
              Effect.flatMap((worker) => worker.drain(10)),
              Effect.provide(workerLayer),
            );
            assert.strictEqual(drained, 1);

            const parsed = JSON.parse(NodeFS.readFileSync(queueFile, "utf8"));
            assert.deepStrictEqual(parsed, {
              threadId: allowedThread,
              runId,
              status: "completed",
              completedAt: nowIso,
              excerpt: "",
            });
            // No temp files leaked into queueDir.
            assert.deepStrictEqual(NodeFS.readdirSync(queueDir), ["headless"]);

            // thread.settled also enqueues an idempotent terminal-status.notify effect.
            yield* sink.write({
              events: [
                {
                  id: EventId.make("e-settled"),
                  type: "thread.settled",
                  threadId: allowedThread,
                  occurredAt: now,
                  payload: {
                    ...makeThread(allowedThread, allowedProject, "Normal task", now),
                    settledAt: now,
                  },
                },
              ],
            });
            const settledEffectId = `effect:terminal-status:${allowedThread}:settled:${nowIso}`;
            const settledEffect = Option.getOrThrow(yield* outbox.get(settledEffectId));
            assert.strictEqual(settledEffect.request.type, "terminal-status.notify");
            if (settledEffect.request.type !== "terminal-status.notify") {
              assert.fail("expected terminal-status.notify effect");
            }
            assert.strictEqual(settledEffect.request.status, "settled");
            assert.isUndefined(settledEffect.request.runId);

            // A running terminal-status.notify must not block other effects on the same thread.
            const claimedSettled = Option.getOrThrow(
              yield* outbox.claimNext({ workerId: "status-worker" }),
            );
            assert.strictEqual(claimedSettled.id, settledEffectId);
            yield* outbox.enqueue([
              {
                id: "effect:other-turn-start",
                commandId: CommandId.make("cmd-next-turn"),
                threadId: allowedThread,
                request: { type: "provider-turn.start", runId: RunId.make("run-43") },
              },
            ]);
            const claimedTurn = Option.getOrThrow(
              yield* outbox.claimNext({ workerId: "turn-worker" }),
            );
            assert.strictEqual(claimedTurn.id, "effect:other-turn-start");
          }),
        );
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "refuses symlink or root-level queue targets and fails closed on invalid exclude regex",
  () =>
    Effect.gen(function* () {
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-status-symlink-"));
      const stateDir = NodePath.join(tempRoot, "state");
      const queueDir = NodePath.join(stateDir, "queue");
      const outside = NodePath.join(tempRoot, "outside");
      const queueFile = NodePath.join(queueDir, "headless");
      NodeFS.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
      NodeFS.writeFileSync(outside, "untouched");
      NodeFS.symlinkSync(outside, queueFile);

      try {
        assert.throws(() =>
          writeTerminalStatusMarkerFile("/headless", {
            threadId: ThreadId.make("t1"),
            status: "completed",
            completedAt: "2026-12-08T14:00:00.000Z",
            excerpt: "",
          }),
        );
        assert.throws(() =>
          writeTerminalStatusMarkerFile(queueFile, {
            threadId: ThreadId.make("t1"),
            status: "completed",
            completedAt: "2026-12-08T14:00:00.000Z",
            excerpt: "",
          }),
        );
        assert.strictEqual(NodeFS.readFileSync(outside, "utf8"), "untouched");

        // Invalid exclude regex fails closed (writes nothing).
        NodeFS.unlinkSync(queueFile);
        yield* withEnv(
          { [STATUS_QUEUE_FILE_ENV]: queueFile, [STATUS_QUEUE_EXCLUDE_RE_ENV]: "[unterminated" },
          deliverTerminalStatusNotification({
            threadId: ThreadId.make("t1"),
            status: "completed",
            completedAt: "2026-12-08T14:00:00.000Z",
          }),
        );
        assert.isFalse(NodeFS.existsSync(queueFile));
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }),
);
