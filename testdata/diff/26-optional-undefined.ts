// An optional property read is `number | undefined`, which does not fit `number`.
interface Options {
  host: string;
  port?: number;
}

function portOf(o: Options): number {
  return o.port;
}
