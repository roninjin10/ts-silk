export interface Point {
  x: number;
  y: number;
}

export type Coord = number | string;

export function add(a: number, b: number): number {
  return a + b;
}

export const total: number = add(10, 20);
export const label: Coord = "origin";
