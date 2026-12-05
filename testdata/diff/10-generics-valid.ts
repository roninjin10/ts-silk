// Generics: identity, a generic interface, and explicit and inferred type arguments.
interface Box<T> {
  value: T;
}

function identity<T>(value: T): T {
  return value;
}

function unbox<T>(box: Box<T>): T {
  return box.value;
}

const n: number = identity<number>(42);
const s: string = identity("text");
const boxed: Box<number> = { value: 3 };
export const out: number = unbox(boxed) + n;
export const text: string = s;
