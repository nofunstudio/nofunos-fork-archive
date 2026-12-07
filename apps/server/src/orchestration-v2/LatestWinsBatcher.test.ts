import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeLatestWinsBatcher } from "./LatestWinsBatcher.ts";

it.effect("writes a burst of updates as one flush holding the newest value per key", () =>
  Effect.gen(function* () {
    const flushes: Array<ReadonlyArray<string>> = [];
    const batcher = yield* makeLatestWinsBatcher<string, string>({
      interval: "250 millis",
      flush: (values) => Effect.sync(() => void flushes.push(values)),
      onFailure: () => Effect.void,
    });
    for (let update = 0; update < 1_000; update++) {
      yield* batcher.submit(`session-${update % 10}`, `session-${update % 10}@${update}`);
    }
    assert.strictEqual(flushes.length, 0);
    yield* TestClock.adjust(250);
    assert.strictEqual(flushes.length, 1);
    assert.strictEqual(flushes[0]?.length, 10);
    assert.deepStrictEqual(flushes[0]?.slice(-1), ["session-9@999"]);
    // Nothing waiting means nothing written.
    yield* TestClock.adjust(1_000);
    assert.strictEqual(flushes.length, 1);
  }).pipe(Effect.scoped),
);

it.effect("drops a waiting value that a direct write has superseded", () =>
  Effect.gen(function* () {
    const flushes: Array<ReadonlyArray<string>> = [];
    const batcher = yield* makeLatestWinsBatcher<string, string>({
      interval: "250 millis",
      flush: (values) => Effect.sync(() => void flushes.push(values)),
      onFailure: () => Effect.void,
    });
    yield* batcher.submit("a", "a-old");
    yield* batcher.submit("b", "b-old");
    yield* batcher.discard("a");
    yield* TestClock.adjust(250);
    assert.deepStrictEqual(flushes, [["b-old"]]);
  }).pipe(Effect.scoped),
);

it.effect("reports a failed flush and keeps batching", () =>
  Effect.gen(function* () {
    let failures = 0;
    let written = 0;
    const batcher = yield* makeLatestWinsBatcher<string, number, string>({
      interval: "250 millis",
      flush: (values) =>
        written++ === 0 ? Effect.fail("boom") : Effect.sync(() => void values.length),
      onFailure: () => Effect.sync(() => void failures++),
    });
    yield* batcher.submit("a", 1);
    yield* TestClock.adjust(250);
    yield* batcher.submit("a", 2);
    yield* TestClock.adjust(250);
    assert.strictEqual(failures, 1);
    assert.strictEqual(written, 2);
  }).pipe(Effect.scoped),
);

it.effect("writes what is waiting when the scope closes", () =>
  Effect.gen(function* () {
    const flushes: Array<ReadonlyArray<string>> = [];
    yield* Effect.gen(function* () {
      const batcher = yield* makeLatestWinsBatcher<string, string>({
        interval: "250 millis",
        flush: (values) => Effect.sync(() => void flushes.push(values)),
        onFailure: () => Effect.void,
      });
      yield* batcher.submit("a", "last");
    }).pipe(Effect.scoped);
    assert.deepStrictEqual(flushes, [["last"]]);
  }),
);
