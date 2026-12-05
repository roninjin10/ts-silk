// `ts-silk emit` fixture: types must be erased and the remaining JavaScript must run unchanged.
interface Point { x: number; y: number }
interface Line { from: Point; to: Point; label?: string }
type Name = string;
type Pair<T> = [T, T];
type Reducer = (acc: number, v: number) => number;

const origin: Point = { x: 0, y: 0 };

function dist2(a: Point, b: Point): number {
  const dx: number = a.x - b.x;
  const dy: number = a.y - b.y;
  return dx * dx + dy * dy;
}

function first<T>(p: Pair<T>): T { return p[0]; }

const sum: Reducer = (acc: number, v: number): number => acc + v;

const fact = (n: number): number => {
  if (n <= 1) {
    return 1;
  } else {
    return n * fact(n - 1);
  }
};

function lineLength2(l: Line): number { return dist2(l.from, l.to); }

export function greet(n: Name): string { return "hello " + n; }

export function main(): string {
  const line: Line = { from: origin, to: { x: 3, y: 4 } };
  const xs: Array<number> = [1, 2, 3, 4];
  const [a, b]: Pair<number> = [10, 20];
  const { x, y }: Point = { x: 5, y: 6 };
  let k: number = 0;
  while (k < 3) {
    k = k + 1;
  }
  const parity: string = k > 2 ? "big" : "small";
  return JSON.stringify([
    lineLength2(line),
    first<number>([7, 8]),
    xs.reduce(sum, 0),
    xs.map((v: number): number => v * 2),
    fact(5),
    a + b,
    x * y,
    k,
    parity,
    greet("ts"),
  ]);
}
