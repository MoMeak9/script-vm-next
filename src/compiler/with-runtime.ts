/** Object Environment Record operations for compiler-desugared `with`
 * statements (ECMA-262 HasBinding, GetBindingValue, SetMutableBinding,
 * DeleteBinding and WithBaseObject). A reference resolves to the binding object
 * once; reads and writes repeat the HasProperty check as the specification does.
 * The static fallback callbacks only read, write, typeof or delete the
 * identifier itself, so user expressions never move into another function. */
export const withRuntimeSource = `
  var withUnscopables = Symbol.unscopables;
  function withObject(value) {
    if (value == null) throw new intrinsicTypeError('Cannot convert undefined or null to object');
    return intrinsicObject(value);
  }
  function withReference(object, name) {
    if (!(name in object)) return null;
    var unscopables = object[withUnscopables];
    if (unscopables !== null && (typeof unscopables === 'object' || typeof unscopables === 'function') && unscopables[name]) return null;
    return { object: object, name: name };
  }
  function withRead(reference, strict, read) {
    if (!reference) return read();
    if (!(reference.name in reference.object)) {
      if (strict) throw new intrinsicReferenceError(reference.name + ' is not defined');
      return undefined;
    }
    return reference.object[reference.name];
  }
  function withPut(reference, value, strict, write) {
    if (!reference) {
      write(value);
      return value;
    }
    if (!(reference.name in reference.object) && strict) throw new intrinsicReferenceError(reference.name + ' is not defined');
    if (!intrinsicReflectSet(reference.object, reference.name, value) && strict) {
      throw new intrinsicTypeError("Cannot assign to read only property '" + reference.name + "'");
    }
    return value;
  }
  function withGet(object, name, strict, read) {
    return withRead(withReference(object, name), strict, read);
  }
  function withTypeof(object, name, strict, typeofStatic) {
    var reference = withReference(object, name);
    return reference ? typeof withRead(reference, strict) : typeofStatic();
  }
  function withUpdate(object, name, strict, read, write, increment, prefix) {
    var reference = withReference(object, name);
    var value = withRead(reference, strict, read);
    // The postfix operator applies ToNumeric once, including BigInt values.
    var previous = increment ? value++ : value--;
    withPut(reference, value, strict, write);
    return prefix ? value : previous;
  }
  // Callee records carry the receiver: the with object that resolved the
  // name, or undefined for an ordinary binding.
  function withCalleeOf(callee) {
    return { callee: callee, receiver: undefined };
  }
  function withCallee(object, name, strict, readRecord) {
    var reference = withReference(object, name);
    return reference ? { callee: withRead(reference, strict), receiver: reference.object } : readRecord();
  }
  function withInvoke(target) {
    return intrinsicReflectApply(target.callee, target.receiver, arraySlice(arguments, 1));
  }
  function withDelete(object, name, deleteStatic) {
    return withReference(object, name) ? intrinsicReflectDelete(object, name) : deleteStatic();
  }
`
