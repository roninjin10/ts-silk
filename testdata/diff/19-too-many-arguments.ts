// TS2554: more arguments than parameters.
function add(a: number, b: number): number {
  return a + b;
}

const sum: number = add(1, 2, 3);
