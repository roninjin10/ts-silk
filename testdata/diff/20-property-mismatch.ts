// TS2322 inside an object literal: a property has the wrong type.
interface Config {
  retries: number;
  verbose: boolean;
}

const config: Config = { retries: "three", verbose: true };
