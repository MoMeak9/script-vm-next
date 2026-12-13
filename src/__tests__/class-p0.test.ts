import { describe, it } from 'vitest'
import { expectEquivalent } from './differential'

describe('derived constructor allocation', () => {
  it('reads the final new.target prototype exactly once across default constructors and bound classes', () => {
    expectEquivalent(`
      let reads = 0;
      class A { constructor(value) { this.value = value; this.target = new.target; } }
      class B extends A {}
      class C extends B {}
      const P = new Proxy(C, {
        get(target, key, receiver) {
          if (key === 'prototype') reads++;
          return Reflect.get(target, key, receiver);
        }
      });
      const first = new P(1), second = new (P.bind(null, 2))();
      globalThis.__result = [reads, first.target === P, second.target === P,
        first.value, second.value, first instanceof C, second.constructor === C];
    `)
  })

  it.each(['', "constructor() { log.push('before'); super(); log.push('after'); }"])(
    'defers the second Proxy prototype read until the next construction (#76) %s', constructor => {
      expectEquivalent(`
        for (const reflect of [false, true]) {
          const log = [];
          let hits = 0;
          class Base { constructor() { log.push('base', new.target === Wrapped); } }
          class Derived extends Base { ${constructor} }
          const Wrapped = new Proxy(Derived, {
            get(target, key, receiver) {
              log.push(key);
              if (key === 'prototype' && ++hits === 2) throw new RangeError();
              return Reflect.get(target, key, receiver);
            }
          });
          for (let i = 0; i < 2; i++) {
            try {
              const value = reflect ? Reflect.construct(Derived, [], Wrapped) : new Wrapped();
              log.push(Object.getPrototypeOf(value) === Derived.prototype);
            } catch (error) { log.push(error.name); }
            log.push(hits);
          }
          console.log(log);
        }
      `)
    }
  )

  it('preserves side-effect order and new.target with a custom Reflect.construct prototype getter', () => {
    expectEquivalent(`
      const log = [], prototype = {};
      const Target = (function() {}).bind(null);
      Object.defineProperty(Target, 'prototype', { get() { log.push('prototype'); return prototype; } });
      class Base {
        constructor(value) { log.push('base'); this.target = new.target; this.value = value; }
      }
      class Derived extends Base {
        field = log.push('field');
        constructor(value, extra = 3) {
          log.push(['before', new.target === Target, arguments.length]);
          super(value + extra);
          log.push('after');
        }
      }
      const instance = Reflect.construct(Derived, [4], Target);
      globalThis.__result = [log, instance.target === Target, instance.value,
        Object.getPrototypeOf(instance) === prototype, Derived.length];
    `)
  })

  it('only reaches a throwing prototype getter when the constructor actually calls super()', () => {
    expectEquivalent(`
      const log = [];
      const Target = (function() {}).bind(null);
      Object.defineProperty(Target, 'prototype', { get() { log.push('prototype'); throw new RangeError(); } });
      class Base { constructor() { log.push('base'); } }
      class Derived extends Base {
        constructor(action) {
          log.push(action);
          if (action === 'replace') return { replacement: true };
          if (action === 'throw') throw new SyntaxError();
          super();
        }
      }
      for (const action of ['replace', 'throw', 'super']) {
        try { log.push(Reflect.construct(Derived, [action], Target).replacement); }
        catch (error) { log.push(error.name); }
      }
      globalThis.__result = log;
    `)
  })

  it('does not use public Array species to prepare arguments or inherit flags from Object.prototype', () => {
    expectEquivalent(`
      let reads = 0;
      Object.defineProperty(Array, Symbol.species, { get() { reads++; return Array; } });
      Object.defineProperty(Object.prototype, 'derivedConstructor', { get() { throw new RangeError(); } });
      const Ordinary = function(value) { this.value = value; };
      class Derived extends Ordinary {}
      globalThis.__result = [new Derived(7).value, new Ordinary(4).value, reads];
    `)
  })
})

describe('class field definitions', () => {
  it('defines writable, enumerable, configurable own data properties without calling inherited setters', () => {
    expectEquivalent(`
      const log = [];
      class Base {
        set x(v) { log.push('instance setter'); }
        static set x(v) { log.push('static setter'); }
      }
      class Derived extends Base {
        x = 1; static x = 2; empty; static empty;
        __proto__ = 3; static __proto__ = 4;
      }
      const value = new Derived();
      const descriptor = Object.getOwnPropertyDescriptor;
      globalThis.__result = [log, descriptor(value, 'x'), descriptor(Derived, 'x'),
        descriptor(value, 'empty'), descriptor(Derived, 'empty'),
        descriptor(value, '__proto__'), descriptor(Derived, '__proto__'),
        Object.getPrototypeOf(value) === Derived.prototype, Object.getPrototypeOf(Derived) === Base];
    `)
  })

  it('uses DefineProperty on the object returned by super and stops on a failed definition', () => {
    expectEquivalent(`
      const log = [];
      class Base {
        constructor() {
          return new Proxy({}, {
            set() { log.push('set'); return true; },
            defineProperty(target, key, descriptor) { log.push([key, descriptor]); return key !== 'fail'; }
          });
        }
      }
      class C extends Base {
        ok = 1; fail = 2; skipped = log.push('unreachable');
        constructor() { log.push('before'); super(); log.push('after'); }
      }
      try { new C(); } catch (error) { log.push(error.name); }
      globalThis.__result = log;
    `)
  })

  it('coerces field keys once in declaration order before running static blocks and instance values', () => {
    expectEquivalent(`
      const log = [], symbol = Symbol('key');
      const key = { [Symbol.toPrimitive](hint) { log.push(hint); return symbol; } };
      class Parent { static get inherited() { return this.value; } }
      class Child extends Parent {
        [(log.push('first'), key)] = log.push('instance');
        static value = log.push('static value');
        static { log.push(['block', super.inherited]); }
        [(log.push('method'), 'method')]() {}
        static [(log.push('last'), 'last')] = log.push('static last');
        static { class Nested { static [(log.push('nested key'), 'key')] = log.push('nested value'); } }
      }
      const first = new Child(), second = new Child();
      globalThis.__result = [log, first[symbol], second[symbol], Child.last];
    `)
  })

  it('keeps field scope independent of constructor bindings and initializes immediately after super()', () => {
    expectEquivalent(`
      const value = 'outer', log = [];
      class Base {
        stored = (log.push('base'), value);
        constructor(value = log.push('parameter')) { log.push(this.stored); }
        get inherited() { return this.stored; }
      }
      class Derived extends Base {
        own = (log.push(['derived', super.inherited, new.target]), value);
        constructor(value) {
          try { log.push(this.own); } catch (error) { log.push(error.name); }
          super(); log.push(this.own);
        }
      }
      new Derived('local');
      globalThis.__result = log;
    `)
  })

  it('preserves field names for anonymous functions, classes, and symbol keys', () => {
    expectEquivalent(`
      const key = Symbol('symbol');
      class C {
        [key] = function () {};
        static named = class { static observed = this.name; };
        #fn = function () {};
        inspect() { return [this[key].name, C.named.name, C.named.observed, this.#fn.name]; }
      }
      globalThis.__result = new C().inspect();
    `)
  })

  it('aborts the entire definition when field key coercion fails, even before earlier static values', () => {
    expectEquivalent(`
      const log = [];
      const key = { toString() { log.push('coerce'); throw new RangeError(); } };
      try {
        class C {
          static before = log.push('before');
          static { log.push('block'); }
          [key] = log.push('value');
          [(log.push('after'), 'after')]() {}
        }
      } catch (e) { log.push(e.name); }
      globalThis.__result = log;
    `)
  })

  it.each([
    ['instance', 'x = build;', 'x'],
    ['private', '#x = build; get x() { return this.#x; }', 'x'],
    ['nested static field', 'Inner = class { static x = build; };', 'Inner.x'],
    ['nested static block', 'Inner = class { static { this.x = build; } };', 'Inner.x'],
  ])('isolates object construction temporaries during reentrant %s initialization', (_label, field, read) => {
    expectEquivalent(`
      let n = 0;
      class C { ${field.replace('build', '(n++, { a: n, b: n === 1 ? new C() : null })')} }
      const outer = new C().${read};
      globalThis.__result = [outer.a, outer.b.${read}.a, n];
    `)
  })

  it.each(['this.item.fn?.()', '(this.item?.fn)()', 'this.item.fn(...[])'])(
    'keeps the original receiver of %s when the getter creates another instance', call => {
      expectEquivalent(`
        let n = 0;
        class C {
          item = {
            id: ++n,
            get fn() { if (n === 1) new C(); return function() { return this.id; }; }
          };
          result = ${call};
        }
        globalThis.__result = [new C().result, n];
      `)
    }
  )
})

for (const isStatic of [false, true]) {
  const qualifier = isStatic ? 'static ' : ''
  const receiver = isStatic ? 'C' : 'new C()'
  describe(`${isStatic ? 'static' : 'instance'} private member references`, () => {
    it('evaluates receivers once and preserves call receivers for methods, fields, and accessors', () => {
      expectEquivalent(`
        const log = [];
        class C {
          ${qualifier}value = 4;
          ${qualifier}#method(n) { return this.value + n; }
          ${qualifier}#field = function(n) { return this.value * n; };
          ${qualifier}get #accessor() { log.push('get'); return this.#method; }
          ${qualifier}run() {
            const self = this;
            function receiver() { log.push('receiver'); return self; }
            function arg() { log.push('arg'); return 3; }
            this.#field.call = null;
            return [receiver().#method(arg()), receiver().#field(arg()), receiver().#accessor(arg()),
              receiver().#method(...[arg()]), log];
          }
        }
        globalThis.__result = (${receiver}).run();
      `)
    })

    it('returns the unbound method with stable identity and a private name', () => {
      expectEquivalent(`
        class C {
          ${qualifier}#method() { return this; }
          ${qualifier}read() { return this.#method; }
        }
        const obj = ${receiver}, method = obj.read();
        const other = ${receiver};
        globalThis.__result = [method === obj.read(), method === other.read(), method.name,
          method() === undefined, method.call(other) === other, Object.hasOwn(method, 'prototype')];
      `)
    })

    it('keeps the receiver of optional private calls and skips arguments only for nullish values', () => {
      expectEquivalent(`
        const log = [];
        class C {
          ${qualifier}#empty;
          ${qualifier}#fn = function () { return this; };
          ${qualifier}run() {
            const receiver = () => { log.push('receiver'); return this; };
            return [receiver().#fn?.() === this, receiver()?.#fn() === this,
              receiver().#empty?.(log.push('unreachable')), log];
          }
        }
        globalThis.__result = (${receiver}).run();
      `)
    })

    it('checks a brand or getter before arguments but checks callability after arguments', () => {
      expectEquivalent(`
        const log = [];
        class C {
          ${qualifier}#method() {}
          ${qualifier}#field = 0;
          ${qualifier}get #accessor() { log.push('getter'); throw new RangeError(); }
          ${qualifier}run() {
            try { ({}).#method(log.push('bad brand')); } catch (e) { log.push(e.name); }
            try { this.#accessor(log.push('bad getter')); } catch (e) { log.push(e.name); }
            try { this.#field(log.push('non-callable')); } catch (e) { log.push(e.name); }
            try { this.#method = log.push('write'); } catch (e) { log.push(e.name); }
          }
        }
        (${receiver}).run(); globalThis.__result = log;
      `)
    })
  })
}

describe('private brand checks', () => {
  it('checks static private methods on read and call, even through inherited public methods', () => {
    expectEquivalent(`
      const log = [];
      class C {
        static #method() { return 1; }
        static read() { return this.#method; }
        static call() { return this.#method(log.push('argument')); }
      }
      class D extends C {}
      try { D.read(); } catch (e) { log.push(e.name); }
      try { D.call(); } catch (e) { log.push(e.name); }
      globalThis.__result = [log, C.call(), C.read() === C.read()];
    `)
  })

  it('captures private storage operations before user code mutates WeakMap methods', () => {
    expectEquivalent(`
      function fail() { throw new Error('unexpected public operation'); }
      WeakMap.prototype.get = WeakMap.prototype.has = WeakMap.prototype.set = fail;
      class C {
        #value = 3;
        run() { return [#value in this, ++this.#value]; }
      }
      globalThis.__result = new C().run();
    `)
  })

  it('distinguishes instance, static, inherited and foreign brands without invoking getters or proxy traps', () => {
    expectEquivalent(`
      const log = [];
      class C {
        #field; #method() {} get #accessor() { throw new Error(); }
        static #static; static #fn() {} static set #setter(value) {}
        static check(value) { return [#field in value, #method in value, #accessor in value,
          #static in value, #fn in value, #setter in value]; }
      }
      class Child extends C {}
      const c = new C();
      for (const obj of [c, new Child(), C, Child, Object.create(c), {}, new Proxy(c, { has() { throw 42; } })])
        log.push(C.check(obj));
      for (const value of [0, false, '', null, undefined, 1n, Symbol()]) {
        try { C.check(value); } catch (error) { log.push(error.name); }
      }
      globalThis.__result = log;
    `)
  })

  it('installs methods before any fields and exposes fields only after initialization', () => {
    expectEquivalent(`
      const log = [];
      class C {
        static { log.push([#a in this, #b in this, this.#b()]); }
        static #a = (#a in this);
        static #b() { return 1; }
        static { log.push([#a in this, this.#a]); }
        first = log.push([#x in this, #y in this, this.#y]);
        #x = (#x in this);
        get #y() { return 2; }
        last = log.push([#x in this, this.#x]);
      }
      new C(); globalThis.__result = log;
    `)
  })

  it('resolves nested private names lexically and keeps the heritage expression in its outer scope', () => {
    expectEquivalent(`
      class Outer {
        #x = 1; #shared = 3;
        make() {
          const outer = this;
          return class Inner extends (#x in outer ? Object : null) {
            #x = 2;
            run() { return [#x in this, #x in outer, this.#x, #shared in outer, outer.#shared]; }
          };
        }
      }
      const Inner = new Outer().make();
      globalThis.__result = new Inner().run();
    `)
  })

  it('rejects duplicate private method installation on a replacement object', () => {
    expectEquivalent(`
      const shared = {}, log = [];
      class Base { constructor() { return shared; } }
      class C extends Base { #method() {} field = log.push('init'); }
      new C(); try { new C(); } catch (error) { log.push(error.name); }
      globalThis.__result = log;
    `)
  })
})
