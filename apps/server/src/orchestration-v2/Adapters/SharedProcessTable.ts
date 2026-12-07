import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

/**
 * One process-table scan shared by every reader, so scans no longer grow with the thread count.
 * A reader names the oldest table it accepts; a recent scan is reused, a running one is joined.
 * Tables only move forward, which the descendant tracker's bookkeeping relies on.
 */
export function makeSharedProcessTable<Row>(
  read: Effect.Effect<ReadonlyArray<Row>>,
  // The wall clock, not Effect's: a table's age is real time even when a test freezes the Clock.
  now: () => number = () => performance.now(),
) {
  let latest: { readonly startedAt: number; readonly rows: ReadonlyArray<Row> } | undefined;
  let inflight:
    | {
        readonly startedAt: number;
        readonly done: Deferred.Deferred<ReadonlyArray<Row>>;
      }
    | undefined;
  let scans = 0;

  /** A table whose scan began no more than `maxAgeMs` ago. */
  const readWithin = (maxAgeMs: number): Effect.Effect<ReadonlyArray<Row>> =>
    Effect.suspend(() => {
      const at = now();
      // Strictly younger, so a reader that passes zero always gets a scan begun after it asked.
      if (latest !== undefined && at - latest.startedAt < maxAgeMs) {
        return Effect.succeed(latest.rows);
      }
      if (inflight !== undefined && at - inflight.startedAt < maxAgeMs) {
        return Deferred.await(inflight.done);
      }
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const entry = { startedAt: at, done: yield* Deferred.make<ReadonlyArray<Row>>() };
          inflight = entry;
          scans += 1;
          const exit = yield* Effect.exit(restore(read));
          // An interrupted or failed scan reads as no rows, which callers treat as a failed read.
          const rows = Exit.isSuccess(exit) ? exit.value : [];
          if (inflight === entry) inflight = undefined;
          if (rows.length > 0 && (latest === undefined || latest.startedAt <= entry.startedAt)) {
            latest = { startedAt: entry.startedAt, rows };
          }
          yield* Deferred.succeed(entry.done, rows);
          if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
          return rows;
        }),
      );
    });

  return {
    readWithin,
    /** Scans started so far, for tests and diagnostics. */
    scans: () => scans,
  };
}
