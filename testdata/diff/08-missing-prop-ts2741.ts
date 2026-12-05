// TS2741: one required property is missing from the object literal.
interface User {
  id: number;
  name: string;
}

const incomplete: User = { id: 1 };
