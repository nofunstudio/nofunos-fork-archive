// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalTimersInEffect:off - worker_threads, plain timers and synchronous fs writes have no Effect equivalent: they must keep working while the event loop is blocked.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * Leaves a reason behind when the server stops answering or goes away. A worker thread, which has
 * its own event loop, watches a heartbeat the main thread writes and reports to stderr when it
 * goes quiet; signals and exits are logged as they happen. Writes are synchronous so lines land.
 */
export interface StallWatchdogOptions {
  /** How long the main thread may be silent before it is reported. */
  readonly stallAfterMs: number;
  /** How often a continuing stall is reported again. */
  readonly repeatEveryMs: number;
  readonly heartbeatMs: number;
  /** How often the worker looks at the heartbeat. */
  readonly checkEveryMs: number;
  /** Where lines go; stderr by default. */
  readonly fd: number;
}

export const DEFAULT_STALL_WATCHDOG_OPTIONS: StallWatchdogOptions = {
  stallAfterMs: 5_000,
  repeatEveryMs: 30_000,
  heartbeatMs: 1_000,
  checkEveryMs: 1_000,
  fd: 2,
};

const MB = 1024 * 1024;

const writeLine = (fd: number, record: Record<string, unknown>) => {
  try {
    NodeFS.writeSync(fd, `${JSON.stringify({ time: new Date().toISOString(), ...record })}\n`);
  } catch {
    // Nowhere to report a failure to report.
  }
};

const WORKER_SOURCE = `
const { workerData } = require("node:worker_threads");
const fs = require("node:fs");
const os = require("node:os");
const { shared, fd, stallAfterMs, repeatEveryMs, checkEveryMs, pid } = workerData;
const beat = new Float64Array(shared);
let reportedAt = 0;
let stalled = false;
const write = (record) => {
  try {
    fs.writeSync(fd, JSON.stringify({ time: new Date().toISOString(), ...record }) + "\\n");
  } catch {}
};
setInterval(() => {
  const now = Date.now();
  const last = beat[0];
  if (last === 0) return;
  const silentMs = now - last;
  if (silentMs >= stallAfterMs) {
    if (!stalled || now - reportedAt >= repeatEveryMs) {
      stalled = true;
      reportedAt = now;
      write({
        level: "warn",
        message: "t3 main thread unresponsive",
        pid,
        silentMs,
        lastHeapUsedMb: beat[1],
        lastRssMb: beat[2],
        rssMbNow: Math.round(process.memoryUsage.rss() / 1048576),
        loadAverage1m: Math.round(os.loadavg()[0] * 10) / 10,
        freeMemMb: Math.round(os.freemem() / 1048576),
      });
    }
  } else if (stalled) {
    stalled = false;
    write({ level: "info", message: "t3 main thread responsive again", pid, silentMs });
  }
}, checkEveryMs);
`;

export const layer = (options: StallWatchdogOptions = DEFAULT_STALL_WATCHDOG_OPTIONS) =>
  Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.sync(() => {
        const { fd } = options;
        const shared = new SharedArrayBuffer(Float64Array.BYTES_PER_ELEMENT * 4);
        const beat = new Float64Array(shared);
        const heartbeat = () => {
          const memory = process.memoryUsage();
          beat[1] = Math.round(memory.heapUsed / MB);
          beat[2] = Math.round(memory.rss / MB);
          beat[0] = Date.now();
        };
        heartbeat();
        const timer = setInterval(heartbeat, options.heartbeatMs);
        timer.unref();

        let worker: NodeWorkerThreads.Worker | undefined;
        try {
          worker = new NodeWorkerThreads.Worker(WORKER_SOURCE, {
            eval: true,
            workerData: {
              shared,
              fd,
              stallAfterMs: options.stallAfterMs,
              repeatEveryMs: options.repeatEveryMs,
              checkEveryMs: options.checkEveryMs,
              pid: process.pid,
            },
          });
          worker.unref();
          worker.on("error", (cause) =>
            writeLine(fd, {
              level: "warn",
              message: "t3 stall watchdog stopped",
              cause: String(cause),
            }),
          );
        } catch (cause) {
          writeLine(fd, {
            level: "warn",
            message: "t3 stall watchdog unavailable",
            cause: String(cause),
          });
        }

        const describe = () => {
          const memory = process.memoryUsage();
          return {
            pid: process.pid,
            uptimeSec: Math.round(process.uptime()),
            rssMb: Math.round(memory.rss / MB),
            heapUsedMb: Math.round(memory.heapUsed / MB),
            loadAverage1m: Math.round((NodeOS.loadavg()[0] ?? 0) * 10) / 10,
          };
        };
        const onSignal = (signal: NodeJS.Signals) =>
          writeLine(fd, { level: "warn", message: `t3 received ${signal}`, ...describe() });
        const onSigterm = () => onSignal("SIGTERM");
        const onSigint = () => onSignal("SIGINT");
        const onCrash = (error: Error, origin: string) =>
          writeLine(fd, {
            level: "error",
            message: "t3 crashing on an uncaught error",
            origin,
            error: error?.stack ?? String(error),
            ...describe(),
          });
        const onExit = (code: number) =>
          writeLine(fd, { level: "info", message: "t3 exiting", code, ...describe() });
        // These only observe: they do not replace the default handling of the signal or error.
        process.on("SIGTERM", onSigterm);
        process.on("SIGINT", onSigint);
        process.on("uncaughtExceptionMonitor", onCrash);
        process.on("exit", onExit);
        return { timer, worker, onSigterm, onSigint, onCrash, onExit };
      }),
      ({ timer, worker, onSigterm, onSigint, onCrash, onExit }) =>
        Effect.sync(() => {
          clearInterval(timer);
          void worker?.terminate();
          process.off("SIGTERM", onSigterm);
          process.off("SIGINT", onSigint);
          process.off("uncaughtExceptionMonitor", onCrash);
          process.off("exit", onExit);
        }),
    ),
  );
