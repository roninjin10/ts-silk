// Effect.ts pricing & request pipeline compiled AOT to WebAssembly by ts-silk
const TaxLayer = Layer.succeed(TaxRate, 15);

export function computeTotal(price: number): Effect<number, number, TaxRate> {
  return Effect.gen(function* () {
    if (price < 0) {
      return yield* Effect.fail(400);
    }
    const rate = yield* TaxRate;
    const tax = price * rate / 100;
    return yield* Effect.succeed(price + tax);
  });
}

export function safeTotal(price: number): number {
  return Effect.catchAll(computeTotal(price), 0);
}

export function customTaxTotal(price: number, customRate: number): number {
  return Effect.provideService(computeTotal(price), TaxRate, customRate);
}

export function scopedCompute(price: number): number {
  return Effect.scoped(computeTotal(price));
}

export function deepChain(n: number): Effect<number, number, TaxRate> {
  return Effect.gen(function* () {
    if (n <= 0) {
      return yield* TaxRate;
    }
    const prev = yield* deepChain(n - 1);
    return prev + n;
  });
}
