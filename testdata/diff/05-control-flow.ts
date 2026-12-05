export function sumTo(n: number): number {
  let acc: number = 0;
  let i: number = 1;
  while (i <= n) {
    acc = acc + i;
    i = i + 1;
  }
  if (acc > 0) {
    return acc;
  }
  return 0;
}
