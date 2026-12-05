// A return statement whose value does not fit the declared return type, on one path only.
function label(n: number): string {
  if (n > 0) {
    return "positive";
  }
  return n;
}
