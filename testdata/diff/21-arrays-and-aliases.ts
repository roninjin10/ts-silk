// Type aliases, array types, and function types that all check.
type Pair = { left: number; right: number };
type Reducer = (acc: number, item: number) => number;

const add: Reducer = (acc: number, item: number): number => acc + item;
const values: number[] = [1, 2, 3];

function sumPair(p: Pair): number {
  return p.left + p.right;
}

export const first: number = values[0] + add(1, 2);
export const total: number = sumPair({ left: 1, right: 2 });
