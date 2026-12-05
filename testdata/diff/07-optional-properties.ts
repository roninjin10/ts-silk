// Optional properties: a literal may omit them, and reading one yields `T | undefined`.
interface Options {
  host: string;
  port?: number;
  secure?: boolean;
}

const minimal: Options = { host: "localhost" };
const full: Options = { host: "example.com", port: 443, secure: true };

function portOf(o: Options): number | undefined {
  return o.port;
}

export const a: number | undefined = portOf(minimal);
export const b: boolean | undefined = full.secure;
export const c: string = minimal.host;
