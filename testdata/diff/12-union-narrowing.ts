// Union narrowing with typeof: each branch sees one member of the union.
type Id = number | string;

function describe(id: Id): string {
  if (typeof id === "string") {
    return id;
  }
  const doubled: number = id * 2;
  return "n";
}

function size(id: Id): number {
  if (typeof id === "number") {
    return id;
  }
  return id.length;
}

export const a: string = describe(7);
export const b: number = size("seven");
