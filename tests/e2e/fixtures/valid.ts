// Valid TypeScript: `ts-silk check` must report 0 errors.
interface Point { x: number; y: number }
type Name = string;
type Pair<T> = [T, T];
function dist2(a: Point, b: Point): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}
function first<T>(p: Pair<T>): T { return p[0]; }
const origin: Point = { x: 0, y: 0 };
const who: Name = "silk";
export function main(): number { return dist2(origin, { x: 3, y: 4 }) + first<number>([1, 2]) + who.length; }
