// Interfaces: object literals that satisfy the declared shape, nested interfaces, readonly fields.
interface Point {
  x: number;
  y: number;
}

interface Segment {
  from: Point;
  to: Point;
  readonly label: string;
}

const origin: Point = { x: 0, y: 0 };
const unit: Point = { x: 1, y: 1 };
const diagonal: Segment = { from: origin, to: unit, label: "diagonal" };

function lengthSquared(s: Segment): number {
  const dx: number = s.to.x - s.from.x;
  const dy: number = s.to.y - s.from.y;
  return dx * dx + dy * dy;
}

export const result: number = lengthSquared(diagonal);
export const name: string = diagonal.label;
