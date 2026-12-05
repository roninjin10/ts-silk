// TS2739: two or more required properties are missing from the object literal.
interface Account {
  id: number;
  owner: string;
  balance: number;
}

const empty: Account = { id: 7 };
