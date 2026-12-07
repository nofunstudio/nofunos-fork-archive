import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A request that has not answered by now is failed, so a client never waits minutes on a stuck server. */
export const DEFAULT_REQUEST_DEADLINE = Duration.seconds(30);

export const REQUEST_DEADLINE_ENV = "T3CODE_REQUEST_TIMEOUT_SECONDS";

export class RequestDeadlineExceeded extends Schema.TaggedError<RequestDeadlineExceeded>()(
  "RequestDeadlineExceeded",
  {
    kind: Schema.Literals(["rpc", "http"]),
    label: Schema.String,
    deadlineMs: Schema.Number,
  },
) {
  override get message() {
    return `${this.kind} ${this.label} did not answer within ${this.deadlineMs} ms`;
  }
}

/**
 * The deadline from T3CODE_REQUEST_TIMEOUT_SECONDS: unset is 30 s, 0 (or "off") turns it off.
 * Anything else that is not a positive number falls back to the default rather than disabling it.
 */
export function resolveRequestDeadline(
  env: Readonly<Record<string, string | undefined>>,
): Duration.Duration | undefined {
  const raw = env[REQUEST_DEADLINE_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return DEFAULT_REQUEST_DEADLINE;
  if (raw === "off" || raw === "0") return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0
    ? Duration.seconds(seconds)
    : DEFAULT_REQUEST_DEADLINE;
}

// Calls that legitimately run long: installs and updates, sign-in waits, clones and pulls, scans
// and searches over large histories, diffs, worktree setup, and device or MCP tool calls.
const LONG_RUNNING_RPC =
  /install|update(server|provider)|clone|signin|auth|reclaim|storagecleanup|\.pull$|stackedaction|publish|generate|triage|calltool|agentsessions|device|search|launchthread|worktree|diff|import|scan|runnow|runaction|refresh|usage|handoff|reconnect|serverprobe|checkotlp/i;

/** Whether an RPC is bounded by the deadline: unary calls are, long-running ones and subscriptions are not. */
export function rpcHasDeadline(method: string, isStream: boolean): boolean {
  return !isStream && !LONG_RUNNING_RPC.test(method);
}

// Routes that hold a request open on purpose: sockets, the MCP transport, proxies and uploads.
const LONG_LIVED_HTTP_PREFIXES = [
  "/ws",
  "/mcp",
  "/api/device-hub",
  "/api/preview",
  "/api/preview-stream",
  "/api/attachments/upload",
  "/api/speech",
];

/** Whether an HTTP request is bounded by the deadline. */
export function httpHasDeadline(input: {
  readonly url: string;
  readonly upgrade: string | undefined;
  readonly accept: string | undefined;
}): boolean {
  if (input.upgrade !== undefined && input.upgrade !== "") return false;
  if (input.accept?.includes("text/event-stream")) return false;
  const queryIndex = input.url.indexOf("?");
  const path = queryIndex === -1 ? input.url : input.url.slice(0, queryIndex);
  return !LONG_LIVED_HTTP_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

export const withRpcDeadline =
  (method: string, deadline: Duration.Duration | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    deadline === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration: deadline,
            orElse: () => {
              const error = new RequestDeadlineExceeded({
                kind: "rpc",
                label: method,
                deadlineMs: Duration.toMillis(deadline),
              });
              return Effect.logWarning("request deadline exceeded", {
                kind: error.kind,
                label: error.label,
                deadlineMs: error.deadlineMs,
              }).pipe(Effect.andThen(Effect.die(error)));
            },
          }),
        );
