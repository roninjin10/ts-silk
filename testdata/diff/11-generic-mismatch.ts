// A generic call whose result does not fit the declared type.
function identity<T>(value: T): T {
  return value;
}

const wrong: string = identity<number>(42);
