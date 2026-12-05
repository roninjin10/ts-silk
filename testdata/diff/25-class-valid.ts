// A class with a constructor, fields, and methods, used through its instance type.
class Counter {
  count: number;
  constructor(start: number) {
    this.count = start;
  }
  increment(by: number): number {
    this.count = this.count + by;
    return this.count;
  }
}

const counter: Counter = new Counter(1);
export const next: number = counter.increment(2);
