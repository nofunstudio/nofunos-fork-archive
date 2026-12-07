import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export interface LatestWinsBatcher<Key, Value> {
  /** Replaces whatever is waiting for `key`; the value is written on the next tick. */
  readonly submit: (key: Key, value: Value) => Effect.Effect<void>;
  /** Drops what is waiting for `key`, because a direct write is about to supersede it. */
  readonly discard: (key: Key) => Effect.Effect<void>;
  /** Writes what is waiting now, in one flush. */
  readonly flushNow: Effect.Effect<void>;
}

/**
 * Collects snapshot-style writes and flushes them together once per interval, keeping only the
 * newest value per key. A failed flush goes to `onFailure` and is not retried: the next snapshot
 * replaces it.
 */
export const makeLatestWinsBatcher = Effect.fn("makeLatestWinsBatcher")(function* <
  Key,
  Value,
  E = never,
>(options: {
  /** Zero writes each value as it is submitted, which keeps tests deterministic. */
  readonly interval: Duration.Input;
  readonly flush: (values: ReadonlyArray<Value>) => Effect.Effect<void, E>;
  readonly onFailure: (cause: Cause.Cause<E>) => Effect.Effect<void>;
}) {
  if (Duration.isZero(Duration.fromInputUnsafe(options.interval))) {
    const writeNow = (values: ReadonlyArray<Value>) =>
      options.flush(values).pipe(Effect.catchCause(options.onFailure));
    return {
      submit: (_key: Key, value: Value) => writeNow([value]),
      discard: (_key: Key) => Effect.void,
      flushNow: Effect.void,
    } satisfies LatestWinsBatcher<Key, Value>;
  }
  const pending = new Map<Key, Value>();
  const flushNow = Effect.suspend(() => {
    if (pending.size === 0) return Effect.void;
    const values = [...pending.values()];
    pending.clear();
    return options.flush(values).pipe(Effect.catchCause(options.onFailure));
  });
  yield* Effect.sleep(options.interval).pipe(
    Effect.andThen(flushNow),
    Effect.forever,
    Effect.forkScoped,
  );
  // Whatever is waiting when the server stops is still written.
  yield* Effect.addFinalizer(() => flushNow);
  return {
    submit: (key: Key, value: Value) =>
      Effect.sync(() => {
        // Re-inserting keeps the map in order of each key's newest update.
        pending.delete(key);
        pending.set(key, value);
      }),
    discard: (key: Key) =>
      Effect.sync(() => {
        pending.delete(key);
      }),
    flushNow,
  };
});
