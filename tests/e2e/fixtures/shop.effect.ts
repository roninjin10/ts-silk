// E2E fixture: Effect.ts program compiled AOT to Wasm by `ts-silk aot`.
// Tags in source order: NotFound=1, Forbidden=2.
let acquired = 0;
let released = 0;
let releaseLog = 0;

const TaxLayer = Layer.succeed(TaxRate, 20);

export function getAcquired(): number { return acquired; }
export function getReleased(): number { return released; }
export function getReleaseLog(): number { return releaseLog; }

export function price(id: number): Effect<number, NotFound | Forbidden, never> {
  return Effect.gen(function* () {
    if (id === 404) {
      return yield* Effect.fail(new NotFound(id));
    }
    if (id === 403) {
      return yield* Effect.fail({ _tag: "Forbidden", code: 403, user: id + 7 });
    }
    return id * 3;
  });
}

export function withTax(id: number): Effect<number, NotFound | Forbidden, TaxRate> {
  return Effect.gen(function* () {
    const p = yield* price(id);
    const rate = yield* TaxRate;
    return p + (p * rate) / 100;
  });
}

export function priceOrZero(id: number): Effect<number, Forbidden, never> {
  return Effect.catchTag(price(id), "NotFound", (e) => Effect.succeed(0 - e));
}

export function priceAll(id: number): number {
  return Effect.catchAll(price(id), (e) => 0 - 1);
}

function open(id: number): Effect<number, NotFound, Scope> {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      if (id === 500) {
        return yield* Effect.fail(new NotFound(id));
      }
      acquired = acquired + 1;
      return id;
    }),
    (conn) => Effect.sync(() => {
      released = released + 1;
      releaseLog = releaseLog * 10 + conn;
    })
  );
}

export function useTwo(a: number, b: number): Effect<number, NotFound, never> {
  return Effect.scoped(Effect.gen(function* () {
    const c1 = yield* open(a);
    const c2 = yield* open(b);
    return c1 * 100 + c2;
  }));
}
