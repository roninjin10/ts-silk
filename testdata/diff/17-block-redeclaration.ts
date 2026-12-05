// Redeclaring a block-scoped binding in the same nested scope.
function f(n: number): number {
  if (n > 0) {
    let count: number = 1;
    let count: number = 2;
    return count;
  }
  return 0;
}
