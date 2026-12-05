// A module whose only closure use is calling a parameter: the table has no entries, and the module
// must still validate. Calling with a null closure traps.
export function invoke(f: number): number {
  return f(1);
}
