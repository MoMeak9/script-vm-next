/** Host operations used only by compiler-generated destructuring/iteration code.
 * Source bindings cannot shadow their reserved LOAD_GLOBAL names.
 */
export const iteratorRuntimeSource = `
  var iteratorIntrinsicApply = Reflect.apply;
  var iteratorIntrinsicConstruct = Reflect.construct;
  var iteratorIntrinsicSymbol = Symbol.iterator;
  var iteratorIntrinsicTypeError = TypeError;
  var iteratorIntrinsicObject = Object;
  var iteratorIntrinsicOwnKeys = Reflect.ownKeys;
  var iteratorIntrinsicDescriptor = Object.getOwnPropertyDescriptor;
  var iteratorIntrinsicDefine = Object.defineProperty;
  function iteratorIsObject(value) {
    return value !== null && (typeof value === 'object' || typeof value === 'function');
  }
  function iteratorStart(value) {
    if (value == null) throw new iteratorIntrinsicTypeError('Value is not iterable');
    var method = value[iteratorIntrinsicSymbol];
    var iterator = iteratorIntrinsicApply(method, value, []);
    if (!iteratorIsObject(iterator)) throw new iteratorIntrinsicTypeError('Iterator is not an object');
    return { iterator: iterator, next: iterator.next, done: false };
  }
  function iteratorStep(record, skipValue) {
    if (record.done) return undefined;
    // A throwing next/done/value operation must not invoke this iterator's return.
    record.done = true;
    var result = iteratorIntrinsicApply(record.next, record.iterator, []);
    if (!iteratorIsObject(result)) throw new iteratorIntrinsicTypeError('Iterator result is not an object');
    if (result.done) return undefined;
    var value = skipValue ? undefined : result.value;
    record.done = false;
    return value;
  }
  function iteratorRest(record) {
    var result = [];
    while (!record.done) {
      var value = iteratorStep(record);
      if (!record.done) appendOwn(result, value);
    }
    return result;
  }
  function iteratorClose(record, abrupt) {
    if (record.done) return;
    record.done = true;
    try {
      var method = record.iterator.return;
      if (method == null) return;
      var result = iteratorIntrinsicApply(method, record.iterator, []);
      if (!iteratorIsObject(result)) throw new iteratorIntrinsicTypeError('Iterator return result is not an object');
    } catch (error) {
      if (!abrupt) throw error;
    }
  }
  function asyncIteratorStart(value) {
    if (value == null) throw new iteratorIntrinsicTypeError('Value is not iterable');
    var method = value[intrinsicAsyncIteratorSymbol];
    if (method == null) {
      var record = iteratorStart(value);
      return { iterator: record.iterator, next: record.next, sync: true, done: true, closeResult: undefined };
    }
    var iterator = iteratorIntrinsicApply(method, value, []);
    if (!iteratorIsObject(iterator)) throw new iteratorIntrinsicTypeError('Iterator is not an object');
    return { iterator: iterator, next: iterator.next, sync: false, done: true, closeResult: undefined };
  }
  // Only AsyncFromSyncIterator awaits the result's value. The native async
  // protocol awaits the result object itself, leaving its value untouched.
  async function asyncFromSync(record, closing) {
    var method = closing ? record.iterator.return : record.next;
    if (closing && method == null) return { value: undefined, done: true };
    var result = iteratorIntrinsicApply(method, record.iterator, []);
    if (!iteratorIsObject(result)) throw new iteratorIntrinsicTypeError('Iterator result is not an object');
    var done = !!result.done;
    return { value: await result.value, done: done };
  }
  function asyncIteratorNext(record) {
    // IteratorClose only applies after a successful next/done/value sequence.
    record.done = true;
    return record.sync ? asyncFromSync(record, false) : iteratorIntrinsicApply(record.next, record.iterator, []);
  }
  function asyncIteratorStep(record, result) {
    if (!iteratorIsObject(result)) throw new iteratorIntrinsicTypeError('Iterator result is not an object');
    if (result.done) return undefined;
    var value = result.value;
    record.done = false;
    return value;
  }
  function asyncIteratorClose(record) {
    if (record.done) return false;
    record.done = true;
    if (record.sync) {
      record.closeResult = asyncFromSync(record, true);
    } else {
      var method = record.iterator.return;
      if (method == null) return false;
      record.closeResult = iteratorIntrinsicApply(method, record.iterator, []);
    }
    return true;
  }
  function asyncIteratorClosed(result) {
    if (!iteratorIsObject(result)) throw new iteratorIntrinsicTypeError('Iterator return result is not an object');
  }
  function requireObject(value) {
    if (value == null) throw new iteratorIntrinsicTypeError('Cannot destructure null or undefined');
    return value;
  }
  function propertyKey(value) {
    // Computed property definition performs the spec ToPropertyKey operation.
    return iteratorIntrinsicOwnKeys({ [value]: 0 })[0];
  }
  function objectRest(value, excludes) {
    var result = {};
    var object = iteratorIntrinsicObject(requireObject(value));
    var keys = iteratorIntrinsicOwnKeys(object);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var excluded = false;
      for (var j = 0; j < excludes.length; j++) if (excludes[j] === key) excluded = true;
      if (excluded) continue;
      var descriptor = iteratorIntrinsicDescriptor(object, key);
      if (descriptor && descriptor.enumerable) {
        iteratorIntrinsicDefine(result, key, { value: object[key], writable: true, enumerable: true, configurable: true });
      }
    }
    return result;
  }
  function flattenArrays(arrays) {
    var result = [];
    var offset = 0;
    for (var i = 0; i < arrays.length; i++) {
      var array = arrays[i];
      for (var j = 0; j < array.length; j++) {
        // Literal holes remain holes; spread operands already contain values.
        var descriptor = iteratorIntrinsicDescriptor(array, j);
        if (descriptor) iteratorIntrinsicDefine(result, offset + j, {
          value: array[j], writable: true, enumerable: true, configurable: true
        });
      }
      offset += array.length;
    }
    result.length = offset;
    return result;
  }
  function* enumerateKeys(value) {
    for (var key in value) yield key;
  }
`
