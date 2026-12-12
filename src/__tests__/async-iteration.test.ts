import { describe, expect, it } from 'vitest'
import { expectAsyncEquivalent, observeAsync } from './async-differential'

describe('async suspension points', () => {
  it('terminates a runaway microtask queue independently of the fixture', () => {
    expect(() => observeAsync('function spin(){queueMicrotask(spin)} spin()', 300)).toThrow(/ETIMEDOUT/)
  })

  it('settles immediately for an async return and runs non-suspending finally synchronously', () => {
    expectAsyncEquivalent(`
      async function ready() {
        try { __events.push('try'); return 1; }
        finally { __events.push('finally'); }
      }
      const result = ready();
      __events.push('after call');
      result.then(() => __events.push('then'));
      globalThis.__result = Promise.race([result, Promise.resolve(2)]);
    `, true)
  })

  it('awaits each thenable once and sends rejections back to the correct catch and finally', () => {
    expectAsyncEquivalent(`
      const thenable = { get then() {
        __events.push('get then');
        return resolve => { __events.push('resolve'); resolve(4); resolve(8); };
      } };
      const run = async () => {
        try {
          __events.push(await thenable);
          __events.push(await Promise.resolve(5));
          await Promise.reject(new RangeError());
        } catch (error) {
          __events.push(error.name);
          return 'caught';
        } finally {
          __events.push('finally');
          await 0;
          return 'override';
        }
      };
      globalThis.__result = run();
      Promise.resolve().then(() => __events.push('tick')).then(() => __events.push('tick 2'));
    `, true)
  })

  it('preserves rejection and synchronous throws across an async boundary', () => {
    expectAsyncEquivalent(`
      async function run() {
        try { throw new SyntaxError(); }
        catch (error) { __events.push(error.name); throw error; }
        finally { await null; __events.push('cleanup'); throw new TypeError(); }
      }
      globalThis.__result = run();
      __events.push('returned');
    `)
    expect(observeAsync('globalThis.__result = Promise.reject(new TypeError())').settled)
      .toEqual({ status: 'rejected', reason: 'TypeError' })
  })

  it('keeps internal continuations independent of public generator protocol changes', () => {
    expectAsyncEquivalent(`
      function* work() { try { yield 1; } finally { yield 2; } }
      const proto = Object.getPrototypeOf(work.prototype);
      const next = proto.next;
      function fail() { throw new RangeError(); }
      proto.next = proto.throw = proto[Symbol.iterator] = fail;
      async function read() {
        try { await Promise.reject(new SyntaxError()); }
        catch (error) { __events.push(error.name); return await 4; }
      }
      const it = work();
      try { it.next(); } catch (error) { __events.push(error.name); }
      for (const key in { a: 1, b: 2 }) __events.push(key);
      globalThis.__result = Promise.all([read(), next.call(it), next.call(it)]);
    `, true)
  })

  it('awaits an async generator return inside its catch region and protects private async frames', () => {
    expectAsyncEquivalent(`
      async function* work() {
        try { return Promise.reject(new RangeError()); }
        catch (error) { return error instanceof RangeError ? 1 : 0; }
      }
      const proto = Object.getPrototypeOf(work.prototype);
      const next = proto.next;
      function fail() { throw new SyntaxError(); }
      proto.next = proto.throw = proto[Symbol.asyncIterator] = fail;
      globalThis.__result = next.call(work());
    `, true)
  })

  it('orders async generator requests against promise callbacks without extra dispatch turns', () => {
    expectAsyncEquivalent(`
      async function* direct() { yield 1; }
      async function* nested() { try { yield 2; } finally { __events.push('finally'); } }
      async function* pause() { await 0; yield 3; }
      async function* syncDelegate() { yield* [4]; }
      async function* asyncDelegate() { yield* direct(); }
      async function* recover() {
        try { return Promise.reject(new Error()); }
        catch (error) { return 5; }
      }
      const it = nested();
      const requests = [
        direct().next(), it.next(), it.next(), pause().next(),
        syncDelegate().next(), asyncDelegate().next(), recover().next(),
      ].map((promise, index) => promise.then(result => {
        __events.push(['job', index]);
        return result;
      }));
      requests.push(Promise.resolve().then(() => __events.push(1)).then(() => __events.push(2))
        .then(() => __events.push(3)).then(() => __events.push(4)));
      globalThis.__result = Promise.all(requests);
    `, true)
  })

  it('retains delegate cleanup and pending return values through a suspended finally', () => {
    expectAsyncEquivalent(`
      async function* inner() {
        try { yield 1; }
        finally { __events.push('inner'); }
      }
      async function* outer() {
        try { yield* inner(); }
        finally { await 0; __events.push('outer'); yield 2; }
      }
      const it = outer();
      globalThis.__result = Promise.all([it.next(), it.return(Promise.resolve(7)), it.next(), it.next()]);
    `)
  })

  it('distinguishes bare returns and fallthrough from explicitly awaiting a returned undefined', () => {
    expectAsyncEquivalent(`
      async function* bare() {
        try { for (let i = 0; i < 2; i++) { if (i === 0) return; } }
        finally { __events.push('finally'); }
        __events.push('unreachable');
      }
      async function* implicit() {}
      async function* explicit() { return undefined; }
      globalThis.__result = Promise.all([
        explicit().next().then(() => __events.push('explicit')),
        implicit().next().then(() => __events.push('implicit')),
        bare().next().then(() => __events.push('bare')),
        Promise.resolve().then(() => __events.push('tick')),
      ]);
    `, true)
  })
})

