// Nested scopes: block-scoped bindings shadow outer ones and closures read enclosing bindings.
const level: number = 0;

function outer(a: number): number {
  const level: number = 1;
  function inner(b: number): number {
    const level: number = 2;
    {
      const level: number = 3;
      if (b > level) {
        return b;
      }
    }
    return a + b + level;
  }
  let total: number = 0;
  let i: number = 0;
  while (i < 3) {
    const step: number = inner(i);
    total = total + step;
    i = i + 1;
  }
  return total + level;
}

export const out: number = outer(level);
