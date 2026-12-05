// TS2345: an argument of the wrong type.
function square(n: number): number {
  return n * n;
}

const bad: number = square("four");
