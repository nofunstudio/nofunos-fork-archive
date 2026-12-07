// @effect-diagnostics nodeBuiltinImport:off - the test blocks the event loop and reads the log file synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as StallWatchdog from "./StallWatchdog.ts";

it.live("reports a blocked main thread from the worker, and that it recovered", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stall-watchdog-"));
    const logPath = NodePath.join(dir, "stderr.log");
    const fd = NodeFS.openSync(logPath, "a");
    try {
      yield* Effect.gen(function* () {
        // Let the worker start and see a heartbeat.
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the worker needs real time to start.
        yield* Effect.sleep("400 millis");
        // Block this thread: no heartbeat, no timers, nothing but the worker can speak.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the worker needs real time to see the recovery.
        yield* Effect.sleep("600 millis");
      }).pipe(
        Effect.provide(
          StallWatchdog.layer({
            stallAfterMs: 500,
            repeatEveryMs: 60_000,
            heartbeatMs: 100,
            checkEveryMs: 100,
            fd,
          }),
        ),
        Effect.scoped,
      );
      const lines = NodeFS.readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const stalled = lines.find((line) => line.message === "t3 main thread unresponsive");
      assert.isDefined(stalled);
      assert.isAtLeast(stalled!.silentMs as number, 500);
      assert.isNumber(stalled!.lastHeapUsedMb);
      assert.isNumber(stalled!.lastRssMb);
      assert.isTrue(lines.some((line) => line.message === "t3 main thread responsive again"));
    } finally {
      NodeFS.closeSync(fd);
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }),
);

it.effect("does nothing but release its hooks when scoped away", () =>
  Effect.gen(function* () {
    const before = process.listenerCount("exit");
    yield* Effect.scoped(
      Layer.build(
        StallWatchdog.layer({
          stallAfterMs: 5_000,
          repeatEveryMs: 30_000,
          heartbeatMs: 1_000,
          checkEveryMs: 1_000,
          fd: -1,
        }),
      ),
    );
    assert.strictEqual(process.listenerCount("exit"), before);
  }),
);
