// Effect.ts pricing & request pipeline compiled AOT to WebAssembly by ts-silk.
//
// Every `number` is an i64 on the Wasm side unless it is annotated `f64` or comes from a float literal.
// Error tags get closed-world integer ids in source order: NotFound=1, Unauthorized=2, ...

// `f64` marks a float-typed binding for the AOT compiler. To TypeScript it is a plain number.
type f64 = number;

interface Order {
  id: number;
  price: number;
  qty: number;
}

interface User {
  id: number;
  role: number;
  credit: number;
}

const SECRET = 4242;

// ---- Services: promoted to fixed $AppEnv Wasm globals --------------------------------------------

const TaxLayer = Layer.succeed(TaxRate, 15);

// A service object lives in the data section. Its methods are closures called with call_indirect.
const UsersLive = Layer.succeed(Users, {
  find: (id) => id === 999
    ? Effect.fail(new NotFound(id))
    : Effect.succeed({ id: id, role: 2, credit: id * 10 }),
});

const AuditLive = Layer.succeed(Audit, {
  record: (userId) => Effect.sync(() => {
    auditSeq = auditSeq + 1;
    return auditSeq;
  }),
});

// ---- Module state: Wasm globals ------------------------------------------------------------------

let auditSeq = 0;
let acquired = 0;
let released = 0;
let releaseLog = 0;

export function getAcquired(): number { return acquired; }
export function getReleased(): number { return released; }
export function getReleaseLog(): number { return releaseLog; }
export function resetCounters(): number {
  auditSeq = 0;
  acquired = 0;
  released = 0;
  releaseLog = 0;
  return 0;
}

// ---- Effect.gen + service + typed failure --------------------------------------------------------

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

// ---- catchTag: selective error handling ----------------------------------------------------------

export function lookupPrice(id: number): Effect<number, NotFound | Unauthorized | Forbidden, never> {
  return Effect.gen(function* () {
    if (id === 404) {
      return yield* Effect.fail(new NotFound(id));
    }
    if (id === 401) {
      return yield* Effect.fail(new Unauthorized(id));
    }
    if (id === 403) {
      return yield* Effect.fail({ _tag: "Forbidden", code: 403, user: id * 2 });
    }
    return id * 10;
  });
}

// Handles NotFound only. Unauthorized and Forbidden keep propagating with their tag and payload.
export function priceOrDefault(id: number): Effect<number, Unauthorized | Forbidden, never> {
  return Effect.catchTag(lookupPrice(id), "NotFound", (e) => Effect.succeed(0 - e));
}

// The Forbidden payload is a struct in linear memory: e.code and e.user are fixed-offset loads.
export function priceOrForbiddenCode(id: number): Effect<number, Unauthorized, never> {
  return Effect.catchTag(priceOrDefault(id), "Forbidden", (e) => e.code + e.user);
}

// A handler for a tag the callee cannot raise is removed at compile time.
export function priceNoValidation(id: number): Effect<number, NotFound | Unauthorized | Forbidden, never> {
  return Effect.catchTag(lookupPrice(id), "ValidationError", () => 0 - 1);
}

export function priceAllHandled(id: number): number {
  return Effect.catchAll(priceOrForbiddenCode(id), (e) => 0 - 401);
}

// ---- Structs: field allocation in linear memory + fixed-offset loads -----------------------------

function lineTotal(order: Order): number {
  return order.price * order.qty;
}

// `order` escapes into lineTotal, so it is bump-allocated. Its property names select the Order layout.
export function orderTotal(id: number, price: number, qty: number): number {
  const order = { id: id, price: price, qty: qty };
  return lineTotal(order) + order.id;
}

// Returns the struct pointer; the host reads the fields at offsets 0, 8, 16.
export function makeOrder(id: number) {
  return { id, price: id * 2, qty: 3 };
}

export function bumpQty(id: number, extra: number): number {
  const order = makeOrder(id);
  order.qty = order.qty + extra;
  order.price += 1;
  return order.price * order.qty;
}

// `p` never escapes: scalar replacement keeps both fields in Wasm locals, with no allocation.
export function localPoint(x: number, y: number): number {
  const p = { x: x, y: y };
  p.x = p.x + 1;
  return p.x * p.y;
}

// ---- acquireRelease + scoped: LIFO finalizer stack in linear memory ------------------------------

function openConn(id: number): Effect<number, NotFound, Scope> {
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

// Both connections are released, newest first, on success and on typed failure.
export function useTwo(a: number, b: number): Effect<number, NotFound, never> {
  return Effect.scoped(Effect.gen(function* () {
    const c1 = yield* openConn(a);
    const c2 = yield* openConn(b);
    if (b === 404) {
      return yield* Effect.fail(new NotFound(b));
    }
    return c1 * 100 + c2;
  }));
}

// No Effect.scoped here: the exported entry owns the root scope and closes it on return.
export function leakyOpen(id: number): Effect<number, NotFound, Scope> {
  return openConn(id);
}

// The release closure captures `weight` by value in a heap closure record.
export function scopedWithCapture(id: number, bonus: number): number {
  return Effect.scoped(Effect.gen(function* () {
    const weight = bonus * 2;
    const r = yield* Effect.acquireRelease(Effect.succeed(id), (res) => {
      released = released + 1;
      releaseLog = res + weight;
    });
    return r + weight;
  }));
}

// Nested scopes close independently: the inner scope closes before the outer one continues.
export function nestedScopes(a: number, b: number): number {
  return Effect.scoped(Effect.gen(function* () {
    const outer = yield* openConn(a);
    const inner = yield* Effect.scoped(openConn(b));
    const marker = releaseLog;
    return outer * 1000 + inner * 10 + marker;
  }));
}

// ---- Closures, f64, strings, constant folding ----------------------------------------------------

export function applyTwice(x: number): number {
  const k = x + 1;
  const add = function (v: number): number {
    return v + k;
  };
  return add(add(x));
}

function double(x: number): number {
  return x * 2;
}

export function mapDouble(x: number): number {
  return Effect.map(Effect.succeed(x), double) + Effect.map(Effect.succeed(x), (v) => v + 1);
}

export function average(a: f64, b: f64): f64 {
  return (a + b) / 2.0;
}

export function hypot(a: number, b: number): f64 {
  return Math.sqrt(a * a + b * b);
}

// f64 arithmetic never narrows to an integer implicitly: Math.trunc is the explicit conversion.
export function discounted(price: number): number {
  const rate = 0.5;
  return Math.trunc(price * rate + 0.25);
}

export function greeting(): string {
  return "hello, wasm";
}

const KB = 1 << 10;

export function folded(x: number): number {
  const limit = KB * 4 - 96;
  if (limit === 4000) {
    return x + limit;
  }
  return unreachableBranch(x);
}

export function shortCircuit(a: number, b: number): number {
  return (a && b) + (a || 7);
}

// ---- Benchmarks ----------------------------------------------------------------------------------

// B1: request pipeline (auth + parse + 2 services + format), mapped to status codes with catchTag.
function authenticate(token: number): Effect<number, Unauthorized, never> {
  return Effect.gen(function* () {
    if (token !== SECRET) {
      return yield* Effect.fail(new Unauthorized(token));
    }
    return 1;
  });
}

function parseUserId(path: number): Effect<number, NotFound | ValidationError, never> {
  return Effect.gen(function* () {
    if (path < 0) {
      return yield* Effect.fail(new ValidationError(path));
    }
    if (path >= 1000000) {
      return yield* Effect.fail(new NotFound(path));
    }
    return path % 1000;
  });
}

function handleRequestInner(token: number, path: number): Effect<number, NotFound | Unauthorized | ValidationError, Users | Audit> {
  return Effect.gen(function* () {
    yield* authenticate(token);
    const id = yield* parseUserId(path);
    const users = yield* Users;
    const user: User = yield* users.find(id);
    const audit = yield* Audit;
    const seq = yield* audit.record(user.id);
    return user.id * 1000 + user.role * 100 + (seq & 63);
  });
}

export function handleRequest(token: number, path: number): number {
  return Effect.catchTag(
    Effect.catchTag(
      Effect.catchTag(handleRequestInner(token, path), "Unauthorized", () => 401),
      "NotFound",
      () => 404
    ),
    "ValidationError",
    () => 400
  );
}

// B2: deep recursive Effect.gen chain with a service read at the leaf.
export function deepChain(n: number): Effect<number, number, TaxRate> {
  return Effect.gen(function* () {
    if (n <= 0) {
      return yield* TaxRate;
    }
    const prev = yield* deepChain(n - 1);
    return prev + n;
  });
}

// B3: tight fail / catchTag loop.
function stepWithError(x: number): Effect<number, NotFound, never> {
  return Effect.gen(function* () {
    if ((x & 3) === 0) {
      return yield* Effect.fail(new NotFound(x));
    }
    return x * 3 + 1;
  });
}

export function errorLoop(iters: number): number {
  let acc = 0;
  let i = 0;
  while (i < iters) {
    const v = Effect.catchTag(stepWithError(i), "NotFound", (e) => e + 1);
    acc = acc + v;
    i = i + 1;
  }
  return acc;
}

// B4: scoped + acquireRelease with a struct resource and a release finalizer.
export function scopedOp(id: number): number {
  return Effect.scoped(Effect.gen(function* () {
    const res = yield* Effect.acquireRelease(
      Effect.sync(() => ({ handle: id, active: 1 })),
      (r) => Effect.sync(() => {
        r.active = 0;
        released = released + 1;
      })
    );
    return (res.handle * 3 + 7) & 65535;
  }));
}
