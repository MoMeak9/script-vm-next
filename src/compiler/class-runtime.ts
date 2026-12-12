/** SetFunctionName uses a symbol's internal description, not a mutable public
 * Symbol.prototype.description property. The key has already been coerced. */
export const classRuntimeSource = `
  var classString = String;
  var classReflectApply = Reflect.apply;
  var classDescriptor = Object.getOwnPropertyDescriptor;
  var classSymbolDescriptionGetter = (function () {
    var descriptor = classDescriptor(Symbol.prototype, 'description');
    return descriptor && descriptor.get;
  })();
  // Symbol.prototype.description is ES2019. Prefer it so Symbol() and
  // Symbol('') stay distinct; String() keeps classes usable on ES2015 hosts,
  // where those two symbols cannot be told apart.
  function classSymbolDescription(symbol) {
    if (classSymbolDescriptionGetter) return classReflectApply(classSymbolDescriptionGetter, symbol, []);
    var description = classString(symbol).slice(7, -1);
    return description === '' ? undefined : description;
  }
  function classFunctionName(key) {
    if (typeof key !== 'symbol') return key;
    var description = classSymbolDescription(key);
    return description === undefined ? '' : '[' + description + ']';
  }

  // Each private name belongs to one class evaluation. Membership must not
  // follow the prototype chain, inspect a Proxy target, or invoke user traps.
  var classPrivateHas = WeakMap.prototype.has;
  var classPrivateGet = WeakMap.prototype.get;
  var classPrivateSet = WeakMap.prototype.set;
  function createPrivateElement(kind, implementation, setter) {
    var members = new intrinsicWeakMap();
    function has(receiver) {
      if (receiver === null || (typeof receiver !== 'object' && typeof receiver !== 'function')) {
        throw new intrinsicTypeError('Private member checks require an object');
      }
      return classReflectApply(classPrivateHas, members, [receiver]);
    }
    function check(receiver) {
      if (!has(receiver)) throw new intrinsicTypeError('Cannot access private member on this object');
    }
    function read(receiver) {
      check(receiver);
      if (kind === 'field') return classReflectApply(classPrivateGet, members, [receiver]);
      if (kind === 'method') return implementation;
      return classReflectApply(implementation, receiver, []);
    }
    function write(receiver, value) {
      check(receiver);
      if (kind === 'field') classReflectApply(classPrivateSet, members, [receiver, value]);
      else if (kind === 'method') throw new intrinsicTypeError('Private method is not writable');
      else classReflectApply(setter, receiver, [value]);
    }
    return {
      has: has,
      read: read,
      init: function(receiver, value) {
        if (has(receiver)) throw new intrinsicTypeError('Cannot initialize the same private elements twice on an object');
        classReflectApply(classPrivateSet, members, [receiver, value]);
      },
      // GetValue precedes evaluating arguments. The callable check belongs to
      // the subsequent call, after the arguments' side effects have run.
      forCall: function(receiver) {
        var fn = read(receiver);
        return function() { return classReflectApply(fn, receiver, arguments); };
      },
      // Keep GetValue/PutValue lazy so a simple assignment checks the brand
      // after its RHS, while compound assignments check before the RHS.
      reference: function(receiver) {
        return intrinsicObjectDefineProperty({}, 'value', {
          get: function() { return read(receiver); },
          set: function(value) { write(receiver, value); }
        });
      }
    };
  }
`
