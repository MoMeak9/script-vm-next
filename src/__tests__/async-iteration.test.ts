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

describe('for await iteration and cleanup', () => {
  it('adapts synchronous iterables and preserves loop scope, labels and symbol shadowing', () => {
    expectAsyncEquivalent(`
      async function run(Symbol) {
        const callbacks = [];
        outer: inner: for await (const value of [Promise.resolve(1), 2, 3]) {
          callbacks.push(() => value);
          if (value === 1) continue outer;
          if (value === 2) continue inner;
          break;
        }
        return callbacks.map(read => read());
      }
      globalThis.__result = run(null);
    `, true)
  })

  it('uses the cached async next, does not unwrap async values and awaits return exactly once', () => {
    expectAsyncEquivalent(`
      const source = {
        index: 0,
        [Symbol.iterator]() { throw new Error('wrong iterator'); },
        [Symbol.asyncIterator]() { return this; },
        get next() {
          __events.push('get next');
          return function () {
            const value = ++this.index;
            __events.push(['next', value]);
            return Promise.resolve({ value: Promise.resolve(value), done: false });
          };
        },
        get return() {
          __events.push('get return');
          return async function () { await 0; __events.push('closed'); return {}; };
        }
      };
      globalThis.__result = (async () => {
        let count = 0;
        label: for await (const value of source) {
          __events.push([value instanceof Promise, await value]);
          if (++count === 1) continue label;
          break;
        }
        __events.push('after');
        return count;
      })();
    `, true)
  })

  it('propagates next failures without closing, including after a successful step', () => {
    expectAsyncEquivalent(`
      globalThis.__result = (async () => {
        for (const failure of ['next', 'done', 'value', 'primitive']) {
          let count = 0;
          const source = {
            [Symbol.asyncIterator]() { return this; },
            next() {
              if (!count++) return { value: 1 };
              if (failure === 'next') return Promise.reject(new RangeError());
              if (failure === 'primitive') return 0;
              return {
                get done() { if (failure === 'done') throw new SyntaxError(); return false; },
                get value() { throw new ReferenceError(); }
              };
            },
            return() { __events.push('unexpected close'); return {}; }
          };
          try { for await (const x of source) __events.push(x); }
          catch (error) { __events.push([failure, error.name]); }
        }
        return 'done';
      })();
    `)
  })

  it('keeps a body throw over failed cleanup, but replaces break and return', () => {
    expectAsyncEquivalent(`
      async function work(action, failure) {
        const source = {
          [Symbol.asyncIterator]() { return this; },
          next() { return { value: 1, done: false }; },
          return() {
            __events.push(['close', action, failure]);
            if (failure === 'throw') throw new RangeError();
            if (failure === 'primitive') return 1;
            return Promise.reject(new ReferenceError());
          }
        };
        try {
          for await (const x of source) {
            if (action === 'throw') throw new SyntaxError();
            if (action === 'return') return x;
            break;
          }
        } catch (error) { __events.push(error.name); }
      }
      globalThis.__result = (async () => {
        for (const action of ['break', 'return', 'throw']) {
          for (const failure of ['throw', 'primitive', 'reject']) await work(action, failure);
        }
      })();
    `)
  })

  it('awaits synchronous return values on an outer continue and closes a suspended generator', () => {
    expectAsyncEquivalent(`
      function values() {
        return {
          [Symbol.iterator]() { return this; },
          next() { return { value: 1 }; },
          return() { return { done: true, value: Promise.resolve().then(() => __events.push('closed')) }; }
        };
      }
      async function* read() {
        try { for await (const value of values()) yield value; }
        finally { __events.push('finally'); }
      }
      globalThis.__result = (async () => {
        outer: for (const x of [1, 2]) {
          for await (const value of values()) { __events.push(x); continue outer; }
        }
        const it = read();
        return [await it.next(), await it.return(7)];
      })();
    `)
  })
})

describe('sync yield* results', () => {
  it.each(['next', 'throw', 'return'])('reads done once and leaves unfinished %s values lazy', method => {
    expectAsyncEquivalent(`
      function result(id) {
        let reads = 0;
        return {
          get done() { __events.push(id); if (++reads > 1) throw new RangeError(); return false; },
          get value() { throw new Error('early value'); }
        };
      }
      const first = result('first'), second = result('second');
      let started = false;
      const source = {
        [Symbol.iterator]() { return this; },
        next() { if (started) return second; started = true; return first; },
        throw() { return second; },
        return() { return second; }
      };
      function* work() {
        try { try { yield* source; } finally { __events.push('inner'); } }
        finally { __events.push('outer'); }
      }
      const it = work();
      globalThis.__result = [it.next() === first, it.${method}(7) === second];
    `)
  })
})
