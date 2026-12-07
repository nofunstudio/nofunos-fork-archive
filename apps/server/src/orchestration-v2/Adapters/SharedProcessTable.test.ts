import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";

import { makeClaudeDescendantTracker } from "./ClaudeAdapterV2.ts";
import { makeSharedProcessTable } from "./SharedProcessTable.ts";

// The table ages in real time, so the tests move a clock of their own.
const makeClock = () => {
  let at = 0;
  return { now: () => at, advance: (ms: number) => void (at += ms) };
};

describe("makeSharedProcessTable", () => {
  it.effect("serves readers from one scan while it is recent enough, then scans again", () =>
    Effect.gen(function* () {
      let calls = 0;
      const clock = makeClock();
      const table = makeSharedProcessTable(
        Effect.sync(() => [++calls]),
        clock.now,
      );
      assert.deepStrictEqual(yield* table.readWithin(2_000), [1]);
      assert.deepStrictEqual(yield* table.readWithin(2_000), [1]);
      clock.advance(1_999);
      assert.deepStrictEqual(yield* table.readWithin(2_000), [1]);
      clock.advance(1);
      assert.deepStrictEqual(yield* table.readWithin(2_000), [2]);
      assert.strictEqual(table.scans(), 2);
    }),
  );

  it.effect("lets a reader that needs a current table ignore an older scan", () =>
    Effect.gen(function* () {
      let calls = 0;
      const clock = makeClock();
      const table = makeSharedProcessTable(
        Effect.sync(() => [++calls]),
        clock.now,
      );
      yield* table.readWithin(2_000);
      clock.advance(300);
      assert.deepStrictEqual(yield* table.readWithin(250), [2]);
      // Zero never reuses a scan, even one that just finished.
      assert.deepStrictEqual(yield* table.readWithin(0), [3]);
    }),
  );

  it.effect("joins a scan already running instead of starting another", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const table = makeSharedProcessTable(
        Deferred.await(release).pipe(Effect.andThen(Effect.sync(() => [++calls]))),
      );
      const readers = yield* Effect.forEach(Array.from({ length: 20 }), () =>
        table.readWithin(2_000).pipe(Effect.forkChild({ startImmediately: true })),
      );
      yield* Deferred.succeed(release, undefined);
      const results = yield* Effect.forEach(readers, Fiber.join);
      assert.strictEqual(table.scans(), 1);
      for (const rows of results) assert.deepStrictEqual(rows, [1]);
    }),
  );

  it.effect("reads an interrupted scan as no rows for the readers that joined it", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const table = makeSharedProcessTable<number>(
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const owner = yield* table
        .readWithin(2_000)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      const joiner = yield* table
        .readWithin(2_000)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(owner);
      assert.deepStrictEqual(yield* Fiber.join(joiner), []);
    }),
  );

  it.effect(
    "polling from many trackers costs one scan per window, not one per tracker per tick",
    () =>
      Effect.gen(function* () {
        let scans = 0;
        const clock = makeClock();
        const table = makeSharedProcessTable(
          Effect.sync(() => {
            scans += 1;
            return [{ pid: 1, ppid: 0, pgid: 1, started: "Sun Nov 15 10:00:00 2026" }];
          }),
          clock.now,
        );
        const readRecent = table.readWithin(2_000);
        const trackers = Array.from({ length: 20 }, (_, index) =>
          makeClaudeDescendantTracker(1000 + index, readRecent),
        );
        const pollers = yield* Effect.forEach(trackers, (tracker) =>
          tracker.refresh.pipe(
            Effect.repeat(Schedule.spaced("1 second")),
            Effect.forkChild({ startImmediately: true }),
          ),
        );
        for (let second = 0; second < 120; second++) {
          clock.advance(1_000);
          yield* TestClock.adjust("1 second");
        }
        yield* Effect.forEach(pollers, Fiber.interrupt);
        // 20 trackers polling every second for two minutes was 2,400 scans.
        assert.isAtMost(scans, 61);
        assert.isAtLeast(scans, 40);
      }),
  );
});
