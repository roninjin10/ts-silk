// Optional and default parameters: both call shapes are valid.
function greet(name: string, greeting?: string): string {
  if (greeting === undefined) {
    return name;
  }
  return greeting;
}

function scale(n: number, factor: number = 2): number {
  return n * factor;
}

export const a: string = greet("Ada");
export const b: string = greet("Ada", "Hello");
export const c: number = scale(4);
export const d: number = scale(4, 3);
