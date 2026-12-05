// TS2741 one level down: the inner object literal is missing a required property.
interface Inner {
  a: number;
  b: number;
}

interface Outer {
  inner: Inner;
}

const value: Outer = { inner: { a: 1 } };
