import { describe, expect, it } from 'vitest'
import { expectAsyncEquivalent } from './async-differential'
import { expectEquivalent } from './differential'

// Issue #72 asks for seeded differential coverage of the ES2016+ lowering and
// VM-created objects from issue #71. Each seed varies values but keeps every
// observable deterministic: return values, exception-free evaluation,
// property descriptors, iteration counts and key order. A failure reports the
// seed and the minimal fixture so it can be replayed directly.

function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function syncFixture(seed: number): string {
  const next = random(seed)
  const flag = Math.floor(next() * 2)
  const increment = 1 + Math.floor(next() * 5)
  return `
    const seed = ${seed};
    const flag = ${flag};
    const increment = ${increment};
    const fallback = flag ? null : { deep: { value: seed } };
    const chained = fallback?.deep?.value ?? -1;
    let logical = 0;
    logical ||= increment;
    logical &&= logical + seed % 3;
    const big = BigInt(increment) ** 3n;
    class Example {
      static tag = 'E' + increment;
      field = seed * 2;
      #secret = increment + 3;
      constructor() { this.total = this.field + this.#secret; }
      has(value) { return #secret in value; }
      static { this.initialized = seed % 3; }
    }
    class Derived extends Example { extra = seed + increment; }
    const instance = new Derived();
    const { a, ...rest } = { a: seed, b: increment, c: chained };
    const spread = { ...rest, logical, big: String(big) };
    let nextCalls = 0;
    const iterable = {
      [Symbol.iterator]() {
        let index = 0;
        return {
          next() { nextCalls++; return index < 3 ? { value: index++ * increment, done: false } : { done: true } },
          return() { nextCalls += 10; return { done: true } },
        };
      },
    };
    const iterated = [];
    for (const value of iterable) iterated.push(value);
    const descriptor = Object.getOwnPropertyDescriptor(instance, 'field');
    globalThis.__result = {
      chained, logical, big: String(big), rest, spread, iterated,
      total: instance.total, extra: instance.extra, initialized: Example.initialized,
      descriptor: descriptor && {
        value: descriptor.value, enumerable: descriptor.enumerable,
        writable: descriptor.writable, configurable: descriptor.configurable,
      },
      privateBrand: instance.has(instance) && !instance.has({}),
      keys: Reflect.ownKeys(instance).map(String),
      nextCalls,
    };
  `
}

function asyncFixture(seed: number): string {
  const next = random(seed * 7919 + 17)
  const steps = 1 + Math.floor(next() * 4)
  return `
    const order = [];
    let state = 0;
    async function work() {
      order.push('start');
      try {
        for (let index = 0; index < ${steps}; index++) {
          await null;
          state += index + ${seed % 5};
          order.push('await:' + index);
        }
        return state;
      } finally {
        order.push('finally');
      }
    }
    const promise = work();
    order.push('after');
    Promise.resolve().then(() => order.push('microtask'));
    globalThis.__result = promise.then(value => {
      order.push('then');
      return { value, order: [...order] };
    });
  `
}

describe('seeded ES2016+ differential', () => {
  it.each(Array.from({ length: 16 }, (_, index) => index + 1))('matches native for sync seed %i', seed => {
    const source = syncFixture(seed)
    try {
      expectEquivalent(source, { runtime: 'auto' })
      expectEquivalent(source, { runtime: 'full' })
    } catch (error) {
      const wrapped = new Error(`seed ${seed} failed; replay fixture:\n${source}\n${error}`)
      ;(wrapped as Error & { cause?: unknown }).cause = error
      throw wrapped
    }
  })

  it.each(Array.from({ length: 8 }, (_, index) => index + 101))('matches native async order for seed %i', seed => {
    const source = asyncFixture(seed)
    try {
      expectAsyncEquivalent(source)
    } catch (error) {
      const wrapped = new Error(`seed ${seed} failed; replay fixture:\n${source}\n${error}`)
      ;(wrapped as Error & { cause?: unknown }).cause = error
      throw wrapped
    }
  })

  it('keeps class, private-brand and descriptor observations stable across runtimes', () => {
    const source = syncFixture(42)
    // The fixture's own result shape is the comparison; running it twice with
    // each runtime catches a non-deterministic descriptor or key order.
    expect(() => expectEquivalent(source, { runtime: 'auto' })).not.toThrow()
    expect(() => expectEquivalent(source, { runtime: 'full' })).not.toThrow()
  })
})
