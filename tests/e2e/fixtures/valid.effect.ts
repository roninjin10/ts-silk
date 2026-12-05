// Valid Effect.ts: `ts-silk check` must report 0 errors.
class NotFound { readonly _tag = "NotFound"; constructor(readonly id: number) {} }
export function lookup(id: number): Effect<number, NotFound, never> {
  return Effect.gen(function* () {
    if (id === 404) {
      return yield* Effect.fail(new NotFound(id));
    }
    return id * 10;
  });
}
export function safe(id: number): Effect<number, never, never> {
  return Effect.catchAll(lookup(id), (e) => Effect.succeed(0 - 1));
}
