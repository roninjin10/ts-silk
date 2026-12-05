// A union is not assignable to one of its members without narrowing.
type Id = number | string;

function toNumber(id: Id): number {
  return id;
}
