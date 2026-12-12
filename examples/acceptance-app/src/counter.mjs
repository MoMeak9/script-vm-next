// Class state used by the acceptance fixture. Original work, Apache-2.0.
export class Counter {
  static instances = 0
  #total

  constructor(start) {
    this.#total = start
    Counter.instances += 1
  }

  add(amount) {
    this.#total += amount
    return this
  }

  get total() {
    return this.#total
  }
}

export function createCounter(start) {
  return new Counter(start)
}
