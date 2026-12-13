import { argumentsRuntimeSource } from './arguments-runtime'
import { BINARY_OPS, OPCODES, UNARY_OPS } from '../runtime/opcodes'
import { iteratorRuntimeSource } from './iterator-runtime'
import { classRuntimeSource } from './class-runtime'
import { templateRuntimeSource } from './template-runtime'
import { withRuntimeSource } from './with-runtime'
import { objectRuntimeSource } from './object-runtime'
import { analyzeRuntimeRequirements } from './runtime-requirements'
import { assembleRuntimeSource } from './runtime-assembly'
import type { ProgramArtifact, RuntimeMode } from './types'

/** Keep one semantic implementation; specialize only at compile time. */
export function generateRuntimeSource(artifact?: ProgramArtifact, mode: RuntimeMode = artifact ? 'auto' : 'full'): string {
  if (mode !== 'auto' && mode !== 'full') throw new Error(`Unknown runtime mode: ${String(mode)}`)
  const source = fullRuntimeSource ??= generateFullRuntimeSource()
  if (!artifact) return source
  const requirements = analyzeRuntimeRequirements(artifact)
  return mode === 'full' ? source : assembleRuntimeSource(source, requirements)
}

let fullRuntimeSource: string | undefined

function generateFullRuntimeSource(): string {
  return `
function __scriptvmRun(metadata, globalObject, __vm_import) {
  var OPCODES = ${JSON.stringify(OPCODES)};
  var BINARY_OPS = ${JSON.stringify(BINARY_OPS)};
  var UNARY_OPS = ${JSON.stringify(UNARY_OPS)};
  var NORMAL = 'normal';
  var RETURN = 'return';
  var THROW = 'throw';
  var JUMP = 'jump';

  // Frontend-generated helpers use names that cannot occur as source bindings.
  // Capture their intrinsics outside interpreted lexical scopes; a parameter
  // named Object or WeakMap must not change private field operator semantics.
  var intrinsicObject = Object;
  var intrinsicArray = Array;
  var intrinsicObjectCreate = Object.create;
  var intrinsicObjectDefineProperty = Object.defineProperty;
  var intrinsicObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var intrinsicObjectGetPrototypeOf = Object.getPrototypeOf;
  var intrinsicObjectSetPrototypeOf = Object.setPrototypeOf;
  var intrinsicWeakMap = WeakMap;
  var intrinsicWeakSet = WeakSet;
  var intrinsicBigInt = globalObject.BigInt;
  var intrinsicTypeError = TypeError;
  var intrinsicReferenceError = ReferenceError;
  var intrinsicSyntaxError = SyntaxError;
  var intrinsicEval = eval;
  var intrinsicEvalError = EvalError;
  var intrinsicObjectIsExtensible = Object.isExtensible;
  var intrinsicReflect = Reflect;
  var intrinsicReflectApply = Reflect.apply;
  var intrinsicReflectConstruct = Reflect.construct;
  var intrinsicReflectSet = Reflect.set;
  var intrinsicReflectDelete = Reflect.deleteProperty;
  var intrinsicIteratorSymbol = Symbol.iterator;
  var intrinsicAsyncIteratorSymbol = Symbol.asyncIterator;
  var intrinsicReflectOwnKeys = Reflect.ownKeys;

  // Compiler helper namespaces must not observe later edits to public Object
  // and Reflect methods. A bound Object keeps its native call/construct behavior;
  // copying own descriptors also retains the original prototype and static API.
  function snapshotIntrinsic(source, target) {
    var keys = intrinsicReflectOwnKeys(source);
    for (var i = 0; i < keys.length; i++) {
      intrinsicObjectDefineProperty(target, keys[i], intrinsicObjectGetOwnPropertyDescriptor(source, keys[i]));
    }
    return target;
  }
  var compilerObject = snapshotIntrinsic(intrinsicObject,
    intrinsicReflectApply(Function.prototype.bind, intrinsicObject, [undefined]));
  var compilerReflect = snapshotIntrinsic(intrinsicReflect, intrinsicObjectCreate(null));
  var intrinsicProxy = Proxy;
  var intrinsicArrayPrototype = Array.prototype;
  var intrinsicObjectPrototype = Object.prototype;
  var intrinsicArraySlice = Array.prototype.slice;
  function arraySlice(value, start) { return intrinsicReflectApply(intrinsicArraySlice, value, [start]); }
  // CreateDataProperty for interpreter-owned arrays: unlike [[Set]] or push, it
  // never reaches setters or read-only properties a program adds to
  // Object.prototype or Array.prototype. The shared descriptor has no
  // prototype, and defining an own data property never runs user code.
  function createOwnDataDescriptor() {
    var descriptor = intrinsicObjectCreate(null)
    descriptor.writable = true
    descriptor.enumerable = true
    descriptor.configurable = true
    return descriptor
  }
  var ownDataDescriptor = createOwnDataDescriptor()
  function defineOwnData(target, key, value) {
    ownDataDescriptor.value = value
    intrinsicObjectDefineProperty(target, key, ownDataDescriptor)
    ownDataDescriptor.value = undefined
  }
  // Interpreter arrays inherit from %Array.prototype%. While its prototype is
  // still %Object.prototype% (whose own prototype is immutable), the "in" check
  // reaches only ordinary objects and runs no user code; when neither holds the
  // index, [[Set]] creates the same own data property, only faster.
  function appendOwn(array, value) {
    var index = array.length
    if (intrinsicObjectGetPrototypeOf(intrinsicArrayPrototype) === intrinsicObjectPrototype && !(index in intrinsicArrayPrototype)) {
      array[index] = value
    } else {
      defineOwnData(array, index, value)
    }
  }
  // Registers, bindings and argument lists must hold own data properties so
  // indexed access never falls through holes to inherited accessors. Array
  // literals create them as fast as new Array(n). Larger frames slice a cached
  // array-like template without a prototype: slice on a non-array uses
  // ArrayCreate, so Array[Symbol.species] and inherited properties cannot
  // supply or observe interpreter storage.
  var denseFactories = (function (u) {
    return [
${Array.from({ length: 33 }, (_, size) => `      function () { return [${Array(size).fill('u').join(', ')}] }`).join(',\n')}
    ]
  })(undefined)
  var denseTemplates = intrinsicObjectCreate(null)
  function denseArray(length) {
    if (length < denseFactories.length) return denseFactories[length]()
    var template = denseTemplates[length]
    if (!template) {
      template = intrinsicObjectCreate(null)
      for (var i = 0; i < length; i++) template[i] = undefined
      template.length = length
      denseTemplates[length] = template
    }
    return intrinsicReflectApply(intrinsicArraySlice, template, [])
  }
  ${argumentsRuntimeSource}
  ${iteratorRuntimeSource}
  ${classRuntimeSource}
  ${templateRuntimeSource}
  ${withRuntimeSource}
  ${objectRuntimeSource}
  function toTemplateString(value) { return \`\${value}\`; }
  // Let the native loader perform ToString after evaluating the options.
  // Delayed conversion also preserves a rejected promise on coercion errors.
  function relativeSpecifier(value, base) {
    return { __proto__: null, toString: function() {
      var s = toTemplateString(value)
      if (s[0] === '.' && (s.length === 1 || s[1] === '/' || s[1] === '.' && (s.length === 2 || s[2] === '/'))) return base + s
      if (s[0] === '/' || /^[a-z][a-z0-9+.\\-]*:/i.test(s)) return s
      throw new intrinsicTypeError('Cannot resolve a computed package import from an inlined module. Use a literal specifier or compileModule.')
    } }
  }
  function readGlobal(name) {
    // Ordinary globals (including script var bindings) skip the intrinsic
    // switch, and the existence check only matters when the read is undefined.
    if (name.charCodeAt(0) !== 64) {
      var value = globalObject[name];
      if (value === undefined && !(name in globalObject)) return readHostLexical(name);
      return value;
    }
    switch (name) {
      case '@script-vm/intrinsic/DynamicImport': return __vm_import;
      case '@script-vm/intrinsic/ImportWithOptions': return __vm_import;
      case '@script-vm/intrinsic/RelativeSpecifier': return relativeSpecifier;
      case '@script-vm/intrinsic/Object': return compilerObject;
      case '@script-vm/intrinsic/WeakMap': return intrinsicWeakMap;
      case '@script-vm/intrinsic/WeakSet': return intrinsicWeakSet;
      case '@script-vm/intrinsic/BigInt':
        if (typeof intrinsicBigInt !== 'function') throw new intrinsicTypeError('BigInt literals require host BigInt support');
        return intrinsicBigInt;
      case '@script-vm/intrinsic/TypeError': return intrinsicTypeError;
      case '@script-vm/intrinsic/ReferenceError': return intrinsicReferenceError;
      case '@script-vm/intrinsic/Reflect': return compilerReflect;
      case '@script-vm/intrinsic/Proxy': return intrinsicProxy;
      case '@script-vm/intrinsic/ArraySlice': return arraySlice;
      case '@script-vm/intrinsic/IteratorStart': return iteratorStart;
      case '@script-vm/intrinsic/IteratorStep': return iteratorStep;
      case '@script-vm/intrinsic/IteratorRest': return iteratorRest;
      case '@script-vm/intrinsic/IteratorClose': return iteratorClose;
      case '@script-vm/intrinsic/AsyncIteratorStart': return asyncIteratorStart;
      case '@script-vm/intrinsic/AsyncIteratorNext': return asyncIteratorNext;
      case '@script-vm/intrinsic/AsyncIteratorStep': return asyncIteratorStep;
      case '@script-vm/intrinsic/AsyncIteratorClose': return asyncIteratorClose;
      case '@script-vm/intrinsic/AsyncIteratorClosed': return asyncIteratorClosed;
      case '@script-vm/intrinsic/RequireObject': return requireObject;
      case '@script-vm/intrinsic/ObjectRest': return objectRest;
      case '@script-vm/intrinsic/PropertyKey': return propertyKey;
      case '@script-vm/intrinsic/FunctionName': return classFunctionName;
      case '@script-vm/intrinsic/CreatePrivateElement': return createPrivateElement;
      case '@script-vm/intrinsic/EnumerateKeys': return function(value) { return syncFrame(enumerateKeys(value)); };
      case '@script-vm/intrinsic/FlattenArrays': return flattenArrays;
      case '@script-vm/intrinsic/Apply': return iteratorIntrinsicApply;
      case '@script-vm/intrinsic/Construct': return iteratorIntrinsicConstruct;
      case '@script-vm/intrinsic/GetTemplateObject': return getTemplateObject;
      case '@script-vm/intrinsic/GlobalDeclarationCheck': return globalDeclarationCheck;
      case '@script-vm/intrinsic/DefineGlobalFunction': return defineGlobalFunction;
      case '@script-vm/intrinsic/GlobalVarDeclarations': return globalVarDeclarations;
      case '@script-vm/intrinsic/DeleteGlobal': return deleteGlobal;
      case '@script-vm/intrinsic/WithObject': return withObject;
      case '@script-vm/intrinsic/WithReference': return withReference;
      case '@script-vm/intrinsic/WithRead': return withRead;
      case '@script-vm/intrinsic/WithPut': return withPut;
      case '@script-vm/intrinsic/WithGet': return withGet;
      case '@script-vm/intrinsic/WithTypeof': return withTypeof;
      case '@script-vm/intrinsic/WithUpdate': return withUpdate;
      case '@script-vm/intrinsic/WithCallee': return withCallee;
      case '@script-vm/intrinsic/WithCalleeOf': return withCalleeOf;
      case '@script-vm/intrinsic/WithInvoke': return withInvoke;
      case '@script-vm/intrinsic/WithDelete': return withDelete;
      case '@script-vm/intrinsic/ToString': return toTemplateString;
      case '@script-vm/intrinsic/ObjectDefineData': return objectDefineData;
      case '@script-vm/intrinsic/ObjectDefineMethod': return objectDefineMethod;
      case '@script-vm/intrinsic/ObjectSetPrototype': return objectSetPrototype;
      case '@script-vm/intrinsic/ObjectSpread': return objectSpread;
      case '@script-vm/intrinsic/ObjectSuperReference': return objectSuperReference;
      case '@script-vm/intrinsic/ObjectSuperDelete': return objectSuperDelete;
      default: throw new intrinsicReferenceError(name + ' is not defined');
    }
  }

  // GlobalDeclarationInstantiation for script output (ECMA-262 CanDeclareGlobal*,
  // HasRestrictedGlobalProperty and CreateGlobal*Binding). The VM keeps lexical
  // declarations private, so only restricted global properties are checked.
  // Splits by hand: String.prototype.split would consult Symbol.split, which an
  // earlier script could have replaced.
  function globalNameList(names) {
    var list = [];
    var current = '';
    for (var i = 0; i < names.length; i++) {
      if (names[i] === ',') {
        appendOwn(list, current);
        current = '';
      } else {
        current += names[i];
      }
    }
    if (names !== '') appendOwn(list, current);
    return list;
  }
  function globalDeclarationCheck(lexicalList, functionList, varList) {
    var lexicalNames = globalNameList(lexicalList), functionNames = globalNameList(functionList), varNames = globalNameList(varList);
    for (var i = 0; i < lexicalNames.length; i++) {
      var restricted = intrinsicObjectGetOwnPropertyDescriptor(globalObject, lexicalNames[i]);
      if (restricted && !restricted.configurable) throw new intrinsicSyntaxError("Identifier '" + lexicalNames[i] + "' has already been declared");
    }
    for (i = 0; i < functionNames.length; i++) {
      var existing = intrinsicObjectGetOwnPropertyDescriptor(globalObject, functionNames[i]);
      var allowed = existing === undefined ? intrinsicObjectIsExtensible(globalObject)
        : existing.configurable || ('value' in existing && existing.writable && existing.enumerable);
      if (!allowed) throw new intrinsicTypeError("Cannot declare global function '" + functionNames[i] + "'");
    }
    for (i = 0; i < varNames.length; i++) {
      if (intrinsicObjectGetOwnPropertyDescriptor(globalObject, varNames[i]) === undefined && !intrinsicObjectIsExtensible(globalObject)) {
        throw new intrinsicTypeError("Cannot declare global variable '" + varNames[i] + "'");
      }
    }
  }
  function defineGlobalFunction(name, value) {
    var existing = intrinsicObjectGetOwnPropertyDescriptor(globalObject, name);
    var descriptor = intrinsicObjectCreate(null);
    descriptor.value = value;
    if (existing === undefined || existing.configurable) {
      descriptor.writable = true;
      descriptor.enumerable = true;
      descriptor.configurable = false;
    }
    intrinsicObjectDefineProperty(globalObject, name, descriptor);
    intrinsicReflectSet(globalObject, name, value);
  }
  function globalVarDeclarations(list) {
    var names = globalNameList(list);
    for (var i = 0; i < names.length; i++) {
      if (intrinsicObjectGetOwnPropertyDescriptor(globalObject, names[i]) === undefined && intrinsicObjectIsExtensible(globalObject)) {
        var descriptor = intrinsicObjectCreate(null);
        descriptor.value = undefined;
        descriptor.writable = true;
        descriptor.enumerable = true;
        descriptor.configurable = false;
        intrinsicObjectDefineProperty(globalObject, names[i], descriptor);
      }
    }
  }
  function deleteGlobal(name) {
    // A host lexical binding is a declarative binding: it cannot be deleted.
    if (!(name in globalObject) && hostLexicalDeclared(name)) return false;
    return intrinsicReflectDelete(globalObject, name);
  }

  // Bindings that other scripts declared with let, const or class live in the
  // host's global lexical environment, not on the global object. Only the
  // identifier itself is evaluated, by indirect eval in the global scope; a
  // host that forbids dynamic evaluation (CSP) keeps the global-object result.
  var hostEvaluation = { blocked: false };
  function hostEvaluate(code) {
    // Once a CSP blocks evaluation, stop trying (each attempt can be reported).
    if (hostEvaluation.blocked) return null;
    try {
      return { value: intrinsicEval(code) };
    } catch (error) {
      if (error instanceof intrinsicEvalError) {
        hostEvaluation.blocked = true;
        return null;
      }
      // The generated helper is invalid for this name (a strict reserved word).
      if (error instanceof intrinsicSyntaxError) return null;
      throw error;
    }
  }
  function readHostLexical(name) {
    var result = name === 'arguments' || name === 'eval' ? null : hostEvaluate(name);
    if (result === null) throw new intrinsicReferenceError(name + ' is not defined');
    return result.value;
  }
  function typeofGlobal(name) {
    // Read first: Node 20's contextified globals also run accessors for the in operator.
    var value = globalObject[name];
    if (value !== undefined || name in globalObject) return typeof value;
    var result = name === 'arguments' || name === 'eval' ? null : hostEvaluate('typeof ' + name);
    return result === null ? 'undefined' : result.value;
  }
  var hostLexicalWriters = intrinsicObjectCreate(null);
  // Returns true when a host lexical binding received the value. Inside the
  // generated functions, arguments and eval name the function's own bindings,
  // so they never resolve to a host declaration.
  function hostLexicalWriter(name) {
    if (name === 'arguments' || name === 'eval') return null;
    var writer = hostLexicalWriters[name];
    if (writer === undefined) {
      var declared = hostEvaluate('(function () { try { ' + name + '; return true; } catch (error) { return false; } })');
      // A named parameter could shadow the destination, e.g. a global let
      // named "value". "arguments" is already excluded above.
      var setter = hostEvaluate('(function () { ' + name + ' = arguments[0]; })');
      writer = hostLexicalWriters[name] = declared === null || setter === null ? null : { declared: declared.value, set: setter.value };
    }
    return writer;
  }
  function hostLexicalDeclared(name) {
    var writer = hostLexicalWriter(name);
    return writer !== null && writer.declared();
  }
  function writeHostLexical(name, value) {
    var writer = hostLexicalWriter(name);
    if (writer === null || !writer.declared()) return false;
    writer.set(value);
    return true;
  }

  function writeGlobal(name, value, strict) {
    if (!(name in globalObject) && writeHostLexical(name, value)) return;
    if (strict && !(name in globalObject)) throw new intrinsicReferenceError(name + ' is not defined');
    if (!intrinsicReflectSet(globalObject, name, value) && strict) throw new intrinsicTypeError('Cannot assign global ' + name);
  }

  // Loose null checks also match document.all, a valid object and receiver.
  function setProperty(object, key, value, strict) {
    // Keep the original receiver (including primitives) when invoking inherited
    // setters. Reflect returns false for writes that sloppy code must ignore.
    if (object === null || object === undefined) throw new intrinsicTypeError('Cannot set property of null or undefined');
    var success = intrinsicReflectSet(intrinsicObject(object), key, value, object);
    if (!success && strict) throw new intrinsicTypeError('Cannot assign to property');
    return value;
  }

  function deleteProperty(object, key, strict) {
    if (object === null || object === undefined) throw new intrinsicTypeError('Cannot delete property of null or undefined');
    var success = intrinsicReflectDelete(intrinsicObject(object), key);
    if (!success && strict) throw new intrinsicTypeError('Cannot delete property');
    return success;
  }

  function binary(op, left, right) {
    switch (op) {
      case BINARY_OPS['+']: return left + right;
      case BINARY_OPS['-']: return left - right;
      case BINARY_OPS['*']: return left * right;
      case BINARY_OPS['/']: return left / right;
      case BINARY_OPS['%']: return left % right;
      case BINARY_OPS['==']: return left == right;
      case BINARY_OPS['===']: return left === right;
      case BINARY_OPS['!=']: return left != right;
      case BINARY_OPS['!==']: return left !== right;
      case BINARY_OPS['>']: return left > right;
      case BINARY_OPS['>=']: return left >= right;
      case BINARY_OPS['<']: return left < right;
      case BINARY_OPS['<=']: return left <= right;
      case BINARY_OPS['&&']: return left && right;
      case BINARY_OPS['||']: return left || right;
      case BINARY_OPS['**']: return left ** right;
      case BINARY_OPS['<<']: return left << right;
      case BINARY_OPS['>>']: return left >> right;
      case BINARY_OPS['>>>']: return left >>> right;
      case BINARY_OPS['&']: return left & right;
      case BINARY_OPS['|']: return left | right;
      case BINARY_OPS['^']: return left ^ right;
      case BINARY_OPS['instanceof']: return left instanceof right;
      case BINARY_OPS['in']: return left in right;
      default: throw new Error('Unsupported binary operator code: ' + op);
    }
  }

  function unary(op, value) {
    switch (op) {
      case UNARY_OPS['!']: return !value;
      case UNARY_OPS['-']: return -value;
      case UNARY_OPS['+']: return +value;
      case UNARY_OPS['typeof']: return typeof value;
      case UNARY_OPS['void']: return void value;
      case UNARY_OPS['~']: return ~value;
      // Postfix update returns ToNumeric(value), including object-to-BigInt
      // coercion. Only this local parameter is modified; user coercion runs once.
      case UNARY_OPS['to_numeric']: return value++;
      case UNARY_OPS['++']: return ++value;
      case UNARY_OPS['--']: return --value;
      default: throw new Error('Unsupported unary operator code: ' + op);
    }
  }

  function resolveEnv(env, depth) {
    var current = env
    while (depth > 0) {
      current = current.parent
      depth -= 1
    }
    return current
  }

  function unwindScope(env, depth) {
    while (env.scopeDepth > depth) env = env.parent
    return env
  }

  function completion(type, value) {
    var record = { type: type, value: value }
    return record
  }

  // Private execution frames must not consult GeneratorPrototype after user
  // code starts. Public generators and user-supplied yield* sources continue
  // to use their actual (possibly modified) prototypes.
  function captureGeneratorMethods(prototype, symbol) {
    return {
      next: prototype.next,
      throw: prototype.throw,
      return: prototype.return,
      [symbol]: function() { return this; }
    };
  }
  var syncFrameMethods = captureGeneratorMethods((function*() {}).prototype, intrinsicIteratorSymbol);
  var asyncFrameMethods = captureGeneratorMethods((async function*() {}).prototype, intrinsicAsyncIteratorSymbol);
  function syncFrame(iterator) {
    return intrinsicObjectSetPrototypeOf(iterator, syncFrameMethods);
  }
  function asyncFrame(iterator) {
    return intrinsicObjectSetPrototypeOf(iterator, asyncFrameMethods);
  }

  // A single sync iterator result travels through the private execution
  // frames as data. Only the public generator's yield* may inspect its done
  // property, or forward the original object with value still untouched.
  function generatorResult(result) {
    var started = false;
    return {
      resume: null,
      next: function(value) {
        if (!started) { started = true; return result; }
        this.resume = completion(NORMAL, value);
        return { done: true, value: undefined };
      },
      throw: function(value) {
        this.resume = completion(THROW, value);
        return { done: true, value: undefined };
      },
      return: function(value) {
        this.resume = completion(RETURN, value);
        return { done: true, value: undefined };
      },
      [intrinsicIteratorSymbol]: function() { return this; }
    };
  }

  function generatorDelegate(record) {
    var state = { type: NORMAL, started: false, iterator: undefined };
    state.iterator = {
      next: function(resume) {
        if (!state.started) {
          state.started = true;
          return iteratorIntrinsicApply(record.next, record.iterator, [undefined]);
        }
        state.type = resume.type;
        if (resume.type === NORMAL) return iteratorIntrinsicApply(record.next, record.iterator, [resume.value]);
        var method = record.iterator[resume.type];
        if (method == null) {
          if (resume.type === THROW) {
            iteratorClose(record, false);
            throw new intrinsicTypeError('The iterator does not provide a throw method');
          }
          return { value: resume.value, done: true };
        }
        return iteratorIntrinsicApply(method, record.iterator, [resume.value]);
      },
      [intrinsicIteratorSymbol]: function() { return this; },
      [intrinsicAsyncIteratorSymbol]: function() { return this; }
    };
    return state;
  }

  function assertInitialized(targetEnv, slot) {
    if (!targetEnv.states[slot]) {
      throw new intrinsicReferenceError("Cannot access '" + targetEnv.slotNames[slot] + "' before initialization")
    }
  }

  function readSlot(targetEnv, slot) {
    assertInitialized(targetEnv, slot)
    return targetEnv.values[slot]
  }

  function writeSlot(targetEnv, slot, value, isInit, strict) {
    var kind = targetEnv.slotKinds[slot]
    if (isInit) {
      targetEnv.values[slot] = value
      targetEnv.states[slot] = 1
      return value
    }
    assertInitialized(targetEnv, slot)
    if (kind === 'function-name') {
      if (strict) throw new intrinsicTypeError('Assignment to immutable function name');
      return value;
    }
    if (kind === 'const') {
      throw new intrinsicTypeError("Assignment to constant variable '" + targetEnv.slotNames[slot] + "'")
    }
    targetEnv.values[slot] = value
    return value
  }

  function createEnv(meta, parentEnv, thisValue, args) {
    var env = {
      values: denseArray(meta.slotCount),
      states: denseArray(meta.slotCount),
      slotKinds: meta.slotKinds,
      slotNames: meta.slotNames,
      parent: parentEnv,
      scopeDepth: 0,
      thisValue: meta.strict || meta.module ? thisValue : thisValue === null || thisValue === undefined ? globalObject : intrinsicObject(thisValue),
      args: args,
    }
    for (var i = 0; i < meta.slotCount; i++) {
      var kind = meta.slotKinds[i]
      if (kind === 'var' || kind === 'function') {
        env.values[i] = undefined
        env.states[i] = 1
      } else {
        env.states[i] = 0
      }
    }
    for (var i = 0; i < meta.parameterSlots.length; i++) {
      var slot = meta.parameterSlots[i]
      env.values[slot] = args[i]
      env.states[slot] = 1
    }
    env.args = createArguments(meta, env, args)
    if (meta.argumentsSlot !== undefined) {
      env.values[meta.argumentsSlot] = env.args
      env.states[meta.argumentsSlot] = 1
    }
    return env
  }

  function createScopeEnv(meta, parentEnv, thisValue, args, slots, sourceEnv) {
    var env = {
      values: denseArray(meta.slotCount),
      states: denseArray(meta.slotCount),
      slotKinds: meta.slotKinds,
      slotNames: meta.slotNames,
      parent: parentEnv,
      scopeDepth: parentEnv.scopeDepth + 1,
      thisValue: thisValue,
      args: args,
    }
    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i]
      if (sourceEnv && sourceEnv.states[slot]) {
        env.values[slot] = sourceEnv.values[slot]
        env.states[slot] = sourceEnv.states[slot]
      } else {
        env.states[slot] = 0
      }
    }
    return env
  }

  function prepareGenerator(functionId, parentEnv, thisValue, args) {
    var meta = metadata.functions[functionId]
    var frame = { env: createEnv(meta, parentEnv, thisValue, args), regs: denseArray(meta.registerCount) }
    if (meta.parameterEnd !== undefined) {
      executeSync(functionId, parentEnv, thisValue, args, undefined, frame, meta.parameterEnd)
    }
    return frame
  }

  // Function.prototype.toString shows a VM function's wrapper, so the wrapper
  // only forwards to a local entry instead of naming interpreter internals.
  function createClosure(functionId, parentEnv) {
    var meta = metadata.functions[functionId]
    var closure
    if (meta.generator) {
      // Let exactly one native async generator own the request queue. Private
      // frames pass suspension requests up synchronously, even through TRY.
      var generator = meta.async ? async function* drive(frame, receiver, args, iterator, step) {
        'use strict';
        if (!iterator) {
          iterator = syncFrame(executeAsyncGenerator(functionId, parentEnv, receiver, args, undefined, frame))
          step = iterator.next()
        }
        while (!step.done) {
          var request = step.value
          var resume = null
          try {
            var value
            if (request.type === RETURN) return request.value
            if (request.type === 'await') value = await request.value
            else if (request.type === 'delegate') value = yield* request.value
            else value = yield request.value
            resume = completion(NORMAL, value)
          } catch (error) {
            resume = completion(THROW, error)
          } finally {
            if (resume === null) {
              // A successful return expression or external .return() bypasses
              // the resume assignment. Keep its value on the native frame
              // while the VM runs finally, unless cleanup replaces it.
              var pending = intrinsicObjectCreate(null)
              var cleanup = iterator.next(completion(RETURN, pending))
              var result = cleanup.done ? cleanup.value
                : yield* asyncFrame(drive(null, null, null, iterator, cleanup))
              if (result !== pending) return result
            }
          }
          step = iterator.next(resume)
        }
        if (step.value !== undefined) return step.value
      } : function*(frame, receiver, args) {
        'use strict';
        var iterator = syncFrame(executeGenerator(functionId, parentEnv, receiver, args, undefined, frame))
        var resume
        for (var step = iterator.next(); !step.done; step = iterator.next(resume)) {
          var request = step.value
          try {
            var value = yield* request
            resume = request.resume || completion('delegate-done', value)
          } catch (error) {
            resume = completion('delegate-error', error)
          } finally {
            // External return normally exits yield*. Resume the VM instead
            // so a pending finally or the delegate can replace that return.
            if (request.resume && request.resume.type === RETURN) {
              resume = request.resume
              continue
            }
          }
        }
        return step.value
      }
      // Parameter expressions run when the generator is called, before its first
      // next(). A concise method keeps this eager wrapper non-constructable.
      var entry = function (receiver, values) {
        var args = argumentValues(values, closure)
        var frame = prepareGenerator(functionId, parentEnv, receiver, args)
        // The native wrapper creates the generator object from its own
        // prototype property, including the %GeneratorPrototype% fallback.
        generator.prototype = closure.prototype
        return generator(frame, receiver, args)
      }
      closure = { invoke() { 'use strict'; return entry(this, arguments) } }.invoke
      intrinsicObjectSetPrototypeOf(closure, intrinsicObjectGetPrototypeOf(generator))
      intrinsicObjectDefineProperty(closure, 'prototype', { value: generator.prototype, writable: true })
    } else if (meta.async) {
      var entry = function (receiver, values, target) {
        return syncFrame(executeAsync(functionId, parentEnv, receiver, argumentValues(values, closure), target))
      }
      // This is the only promise boundary. Running a bytecode range (including
      // try/catch/finally) must not suspend unless it reaches an AWAIT.
      closure = async function () {
        'use strict';
        var task = entry(this, arguments, new.target)
        var step = task.next()
        while (!step.done) {
          var value
          try { value = await step.value }
          catch (error) { step = task.throw(error); continue }
          step = task.next(value)
        }
        return step.value
      }
    } else if (meta.method) {
      var entry = function (receiver, values) {
        return executeSync(functionId, parentEnv, receiver, argumentValues(values, closure), undefined)
      }
      closure = { invoke() { 'use strict'; return entry(this, arguments) } }.invoke
    } else {
      var entry = function (receiver, values, target) {
        return executeSync(functionId, parentEnv, receiver, argumentValues(values, closure), target)
      }
      closure = function () { 'use strict'; return entry(this, arguments, new.target) }
      if (argumentsOwn(meta, 'derivedConstructor') && meta.derivedConstructor) {
        // Ordinary [[Construct]] eagerly reads newTarget.prototype. Derived
        // constructors defer that operation to the base reached by super(),
        // and may throw or return an object without ever allocating this.
        closure = new intrinsicProxy(closure, {
          __proto__: null,
          // The trap already receives a fresh argument array. Slicing it would
          // consult user-defined Array species. Class arguments are unmapped.
          construct: function(_, values, target) {
            return executeSync(functionId, parentEnv, undefined, values, target)
          }
        })
      }
    }
    intrinsicObjectDefineProperty(closure, 'name', {
      value: meta.name === null ? '' : meta.name,
      configurable: true,
      writable: false,
      enumerable: false
    })
    intrinsicObjectDefineProperty(closure, 'length', { value: meta.length, configurable: true })
    return closure
  }

  function executeSync(functionId, parentEnv, thisValue, args, newTarget, frame, end) {
    var meta = metadata.functions[functionId]
    var env = frame ? frame.env : createEnv(meta, parentEnv, thisValue, args)
    var regs = frame ? frame.regs : denseArray(meta.registerCount)
    var code = metadata.bytecode
    function run(start, end) {
      var pc = start
      while (pc < end) {
        var op = code[pc++]
        try {
          switch (op) {
            case OPCODES.NOP:
              break
            case OPCODES.ENTER_SCOPE: {
              var enterCount = code[pc++]
              var enterSlots = denseArray(enterCount)
              for (var enterIndex = 0; enterIndex < enterCount; enterIndex++) {
                enterSlots[enterIndex] = code[pc++]
              }
              env = createScopeEnv(meta, env, env.thisValue, env.args, enterSlots, null)
              break
            }
            case OPCODES.LEAVE_SCOPE:
              env = env.parent
              break
            case OPCODES.REPLACE_SCOPE: {
              var replaceCount = code[pc++]
              var replaceSlots = denseArray(replaceCount)
              for (var replaceIndex = 0; replaceIndex < replaceCount; replaceIndex++) {
                replaceSlots[replaceIndex] = code[pc++]
              }
              env = createScopeEnv(meta, env.parent, env.thisValue, env.args, replaceSlots, env)
              break
            }
            case OPCODES.LOAD_CONST:
              regs[code[pc++]] = metadata.constantPool[code[pc++]]
              break
            case OPCODES.LOAD_UNDEFINED:
              regs[code[pc++]] = undefined
              break
            case OPCODES.MOVE: {
              var moveDst = code[pc++]
              var moveSrc = code[pc++]
              regs[moveDst] = regs[moveSrc]
              break
            }
            case OPCODES.LOAD_SLOT: {
              var dst = code[pc++]
              var depth = code[pc++]
              var slot = code[pc++]
              regs[dst] = readSlot(resolveEnv(env, depth), slot)
              break
            }
            case OPCODES.INIT_SLOT: {
              var initDepth = code[pc++]
              var initSlot = code[pc++]
              var initSrc = code[pc++]
              writeSlot(resolveEnv(env, initDepth), initSlot, regs[initSrc], true)
              break
            }
            case OPCODES.STORE_SLOT: {
              var storeDepth = code[pc++]
              var storeSlot = code[pc++]
              var storeSrc = code[pc++]
              writeSlot(resolveEnv(env, storeDepth), storeSlot, regs[storeSrc], false, code[pc++])
              break
            }
            case OPCODES.LOAD_GLOBAL:
              regs[code[pc++]] = readGlobal(metadata.constantPool[code[pc++]])
              break
            case OPCODES.TYPEOF_GLOBAL:
              regs[code[pc++]] = typeofGlobal(metadata.constantPool[code[pc++]])
              break
            case OPCODES.STORE_GLOBAL:
              writeGlobal(metadata.constantPool[code[pc++]], regs[code[pc++]], code[pc++])
              break
            case OPCODES.LOAD_THIS:
              regs[code[pc++]] = env.thisValue
              break
            case OPCODES.LOAD_ARGUMENTS:
              regs[code[pc++]] = env.args
              break
            case OPCODES.GET_PROP: {
              var getDst = code[pc++]
              var getObj = regs[code[pc++]]
              var getProp = regs[code[pc++]]
              regs[getDst] = getObj[getProp]
              break
            }
            case OPCODES.SET_PROP: {
              var setDst = code[pc++]
              var setObj = regs[code[pc++]]
              var setProp = regs[code[pc++]]
              var setValue = regs[code[pc++]]
              regs[setDst] = setProperty(setObj, setProp, setValue, code[pc++])
              break
            }
            case OPCODES.DELETE_PROP: {
              var delDst = code[pc++]
              var delObj = regs[code[pc++]]
              var delProp = regs[code[pc++]]
              regs[delDst] = deleteProperty(delObj, delProp, code[pc++])
              break
            }
            case OPCODES.LOAD_NEW_TARGET:
              regs[code[pc++]] = newTarget
              break
            case OPCODES.BINARY: {
              var binaryDst = code[pc++]
              var left = regs[code[pc++]]
              var right = regs[code[pc++]]
              regs[binaryDst] = binary(code[pc++], left, right)
              break
            }
            case OPCODES.UNARY: {
              var unaryDst = code[pc++]
              var unaryValue = regs[code[pc++]]
              regs[unaryDst] = unary(code[pc++], unaryValue)
              break
            }
            case OPCODES.ABRUPT_JUMP: {
              var jumpTarget = code[pc++]
              var jumpDepth = code[pc++]
              if (jumpTarget < start || jumpTarget >= end) {
                return completion(JUMP, { target: jumpTarget, depth: jumpDepth })
              }
              env = unwindScope(env, jumpDepth)
              pc = jumpTarget
              break
            }
            case OPCODES.JUMP:
              pc = code[pc]
              break
            case OPCODES.JUMP_IF_FALSE: {
              var condition = regs[code[pc++]]
              var target = code[pc++]
              if (!condition) {
                pc = target
              }
              break
            }
            case OPCODES.JUMP_IF_NOT_NULLISH: {
              var nullishVal = regs[code[pc++]]
              var nullishTarget = code[pc++]
              if (nullishVal !== null && nullishVal !== undefined) {
                pc = nullishTarget
              }
              break
            }
            case OPCODES.TRY: {
              var tryStart = code[pc++]
              var catchStart = code[pc++]
              var finallyStart = code[pc++]
              var after = code[pc++]
              var catchDepth = code[pc++]
              var catchSlot = code[pc++]
              var tryEnd = catchStart !== after ? catchStart : (finallyStart !== after ? finallyStart : after)
              var catchEnd = finallyStart !== after ? finallyStart : after
              var savedEnv = env
              var tryCompletion = run(tryStart, tryEnd)
              env = savedEnv
              if (tryCompletion.type === THROW && catchStart !== after) {
                if (catchSlot >= 0) {
                  env = createScopeEnv(meta, env, env.thisValue, env.args, [catchSlot], null)
                  writeSlot(resolveEnv(env, 0), catchSlot, tryCompletion.value, true)
                }
                tryCompletion = run(catchStart, catchEnd)
                env = savedEnv
              }
              if (finallyStart !== after) {
                var finallyCompletion = run(finallyStart, after)
                if (finallyCompletion.type !== NORMAL) {
                  tryCompletion = finallyCompletion
                }
              }
              env = savedEnv
              if (tryCompletion.type === JUMP && tryCompletion.value.target >= start && tryCompletion.value.target < end) {
                env = unwindScope(env, tryCompletion.value.depth)
                pc = tryCompletion.value.target
                break
              }
              if (tryCompletion.type !== NORMAL) {
                return tryCompletion
              }
              pc = after
              break
            }
            case OPCODES.CALL: {
              var callDst = code[pc++]
              var callFn = regs[code[pc++]]
              var thisIndex = code[pc++]
              var argc = code[pc++]
              var argv = denseArray(argc)
              for (var i = 0; i < argc; i++) {
                argv[i] = regs[code[pc++]]
              }
              var receiver = thisIndex >= 0 ? regs[thisIndex] : undefined
              regs[callDst] = intrinsicReflectApply(callFn, receiver, argv)
              break
            }
            case OPCODES.NEW: {
              var newDst = code[pc++]
              var ctor = regs[code[pc++]]
              var newArgc = code[pc++]
              var newArgs = denseArray(newArgc)
              for (var j = 0; j < newArgc; j++) {
                newArgs[j] = regs[code[pc++]]
              }
              regs[newDst] = intrinsicReflectConstruct(ctor, newArgs)
              break
            }
            case OPCODES.AWAIT:
              throw new Error('await opcode cannot execute in sync function')
            case OPCODES.YIELD:
              throw new Error('yield opcode cannot execute in sync function')
            case OPCODES.MAKE_FUNCTION:
              regs[code[pc++]] = createClosure(code[pc++], env)
              break
            case OPCODES.RETURN:
              return completion(RETURN, regs[code[pc++]])
            case OPCODES.THROW:
              return completion(THROW, regs[code[pc++]])
            case OPCODES.ARRAY_NEW:
              regs[code[pc++]] = []
              break
            case OPCODES.OBJECT_NEW:
              regs[code[pc++]] = {}
              break
            case OPCODES.ARRAY_PUSH: {
              var arr = regs[code[pc++]]
              appendOwn(arr, regs[code[pc++]])
              break
            }
            case OPCODES.OBJECT_SET: {
              var obj = regs[code[pc++]]
              var key = regs[code[pc++]]
              obj[key] = regs[code[pc++]]
              break
            }
            default:
              throw new Error('Unknown opcode: ' + op + ' at pc ' + (pc - 1))
          }
        } catch (error) {
          return completion(THROW, error)
        }
      }

      return completion(NORMAL, undefined)
    }

    var result = run(meta.entry, end === undefined ? meta.end : end)
    if (frame) frame.env = env
    if (result.type === THROW) {
      throw result.value
    }
    return result.value
  }

  function* executeAsync(functionId, parentEnv, thisValue, args, newTarget) {
    var meta = metadata.functions[functionId]
    var env = createEnv(meta, parentEnv, thisValue, args)
    var regs = denseArray(meta.registerCount)
    var code = metadata.bytecode
    function* run(start, end) {
      var pc = start
      while (pc < end) {
        var op = code[pc++]
        try {
          switch (op) {
            case OPCODES.NOP:
              break
            case OPCODES.ENTER_SCOPE: {
              var enterCount = code[pc++]
              var enterSlots = denseArray(enterCount)
              for (var enterIndex = 0; enterIndex < enterCount; enterIndex++) {
                enterSlots[enterIndex] = code[pc++]
              }
              env = createScopeEnv(meta, env, env.thisValue, env.args, enterSlots, null)
              break
            }
            case OPCODES.LEAVE_SCOPE:
              env = env.parent
              break
            case OPCODES.REPLACE_SCOPE: {
              var replaceCount = code[pc++]
              var replaceSlots = denseArray(replaceCount)
              for (var replaceIndex = 0; replaceIndex < replaceCount; replaceIndex++) {
                replaceSlots[replaceIndex] = code[pc++]
              }
              env = createScopeEnv(meta, env.parent, env.thisValue, env.args, replaceSlots, env)
              break
            }
            case OPCODES.LOAD_CONST:
              regs[code[pc++]] = metadata.constantPool[code[pc++]]
              break
            case OPCODES.LOAD_UNDEFINED:
              regs[code[pc++]] = undefined
              break
            case OPCODES.MOVE: {
              var moveDst = code[pc++]
              var moveSrc = code[pc++]
              regs[moveDst] = regs[moveSrc]
              break
            }
            case OPCODES.LOAD_SLOT: {
              var dst = code[pc++]
              var depth = code[pc++]
              var slot = code[pc++]
              regs[dst] = readSlot(resolveEnv(env, depth), slot)
              break
            }
            case OPCODES.INIT_SLOT: {
              var initDepth = code[pc++]
              var initSlot = code[pc++]
              var initSrc = code[pc++]
              writeSlot(resolveEnv(env, initDepth), initSlot, regs[initSrc], true)
              break
            }
            case OPCODES.STORE_SLOT: {
              var storeDepth = code[pc++]
              var storeSlot = code[pc++]
              var storeSrc = code[pc++]
              writeSlot(resolveEnv(env, storeDepth), storeSlot, regs[storeSrc], false, code[pc++])
              break
            }
            case OPCODES.LOAD_GLOBAL:
              regs[code[pc++]] = readGlobal(metadata.constantPool[code[pc++]])
              break
            case OPCODES.TYPEOF_GLOBAL:
              regs[code[pc++]] = typeofGlobal(metadata.constantPool[code[pc++]])
              break
            case OPCODES.STORE_GLOBAL:
              writeGlobal(metadata.constantPool[code[pc++]], regs[code[pc++]], code[pc++])
              break
            case OPCODES.LOAD_THIS:
              regs[code[pc++]] = env.thisValue
              break
            case OPCODES.LOAD_ARGUMENTS:
              regs[code[pc++]] = env.args
              break
            case OPCODES.GET_PROP: {
              var getDst = code[pc++]
              var getObj = regs[code[pc++]]
              var getProp = regs[code[pc++]]
              regs[getDst] = getObj[getProp]
              break
            }
            case OPCODES.SET_PROP: {
              var setDst = code[pc++]
              var setObj = regs[code[pc++]]
              var setProp = regs[code[pc++]]
              var setValue = regs[code[pc++]]
              regs[setDst] = setProperty(setObj, setProp, setValue, code[pc++])
              break
            }
            case OPCODES.DELETE_PROP: {
              var delDst = code[pc++]
              var delObj = regs[code[pc++]]
              var delProp = regs[code[pc++]]
              regs[delDst] = deleteProperty(delObj, delProp, code[pc++])
              break
            }
            case OPCODES.LOAD_NEW_TARGET:
              regs[code[pc++]] = newTarget
              break
            case OPCODES.BINARY: {
              var binaryDst = code[pc++]
              var left = regs[code[pc++]]
              var right = regs[code[pc++]]
              regs[binaryDst] = binary(code[pc++], left, right)
              break
            }
            case OPCODES.UNARY: {
              var unaryDst = code[pc++]
              var unaryValue = regs[code[pc++]]
              regs[unaryDst] = unary(code[pc++], unaryValue)
              break
            }
            case OPCODES.ABRUPT_JUMP: {
              var jumpTarget = code[pc++]
              var jumpDepth = code[pc++]
              if (jumpTarget < start || jumpTarget >= end) {
                return completion(JUMP, { target: jumpTarget, depth: jumpDepth })
              }
              env = unwindScope(env, jumpDepth)
              pc = jumpTarget
              break
            }
            case OPCODES.JUMP:
              pc = code[pc]
              break
            case OPCODES.JUMP_IF_FALSE: {
              var condition = regs[code[pc++]]
              var target = code[pc++]
              if (!condition) {
                pc = target
              }
              break
            }
            case OPCODES.JUMP_IF_NOT_NULLISH: {
              var nullishVal = regs[code[pc++]]
              var nullishTarget = code[pc++]
              if (nullishVal !== null && nullishVal !== undefined) {
                pc = nullishTarget
              }
              break
            }
            case OPCODES.TRY: {
              var tryStart = code[pc++]
              var catchStart = code[pc++]
              var finallyStart = code[pc++]
              var after = code[pc++]
              var catchDepth = code[pc++]
              var catchSlot = code[pc++]
              var tryEnd = catchStart !== after ? catchStart : (finallyStart !== after ? finallyStart : after)
              var catchEnd = finallyStart !== after ? finallyStart : after
              var savedEnv = env
              var tryCompletion = yield* syncFrame(run(tryStart, tryEnd))
              env = savedEnv
              if (tryCompletion.type === THROW && catchStart !== after) {
                if (catchSlot >= 0) {
                  env = createScopeEnv(meta, env, env.thisValue, env.args, [catchSlot], null)
                  writeSlot(resolveEnv(env, 0), catchSlot, tryCompletion.value, true)
                }
                tryCompletion = yield* syncFrame(run(catchStart, catchEnd))
                env = savedEnv
              }
              if (finallyStart !== after) {
                var finallyCompletion = yield* syncFrame(run(finallyStart, after))
                if (finallyCompletion.type !== NORMAL) {
                  tryCompletion = finallyCompletion
                }
              }
              env = savedEnv
              if (tryCompletion.type === JUMP && tryCompletion.value.target >= start && tryCompletion.value.target < end) {
                env = unwindScope(env, tryCompletion.value.depth)
                pc = tryCompletion.value.target
                break
              }
              if (tryCompletion.type !== NORMAL) {
                return tryCompletion
              }
              pc = after
              break
            }
            case OPCODES.CALL: {
              var callDst = code[pc++]
              var callFn = regs[code[pc++]]
              var thisIndex = code[pc++]
              var argc = code[pc++]
              var argv = denseArray(argc)
              for (var i = 0; i < argc; i++) {
                argv[i] = regs[code[pc++]]
              }
              var receiver = thisIndex >= 0 ? regs[thisIndex] : undefined
              regs[callDst] = intrinsicReflectApply(callFn, receiver, argv)
              break
            }
            case OPCODES.NEW: {
              var newDst = code[pc++]
              var ctor = regs[code[pc++]]
              var newArgc = code[pc++]
              var newArgs = denseArray(newArgc)
              for (var j = 0; j < newArgc; j++) {
                newArgs[j] = regs[code[pc++]]
              }
              regs[newDst] = intrinsicReflectConstruct(ctor, newArgs)
              break
            }
            case OPCODES.AWAIT:
              regs[code[pc++]] = yield regs[code[pc++]]
              break
            case OPCODES.YIELD:
              throw new Error('yield opcode cannot execute in async function')
            case OPCODES.MAKE_FUNCTION:
              regs[code[pc++]] = createClosure(code[pc++], env)
              break
            case OPCODES.RETURN:
              return completion(RETURN, regs[code[pc++]])
            case OPCODES.THROW:
              return completion(THROW, regs[code[pc++]])
            case OPCODES.ARRAY_NEW:
              regs[code[pc++]] = []
              break
            case OPCODES.OBJECT_NEW:
              regs[code[pc++]] = {}
              break
            case OPCODES.ARRAY_PUSH: {
              var arr = regs[code[pc++]]
              appendOwn(arr, regs[code[pc++]])
              break
            }
            case OPCODES.OBJECT_SET: {
              var obj = regs[code[pc++]]
              var key = regs[code[pc++]]
              obj[key] = regs[code[pc++]]
              break
            }
            default:
              throw new Error('Unknown opcode: ' + op + ' at pc ' + (pc - 1))
          }
        } catch (error) {
          return completion(THROW, error)
        }
      }

      return completion(NORMAL, undefined)
    }

    var result = yield* syncFrame(run(meta.entry, meta.end))
    if (result.type === THROW) {
      throw result.value
    }
    return result.value
  }

  function* executeGenerator(functionId, parentEnv, thisValue, args, newTarget, frame) {
    var meta = metadata.functions[functionId]
    var env = frame ? frame.env : createEnv(meta, parentEnv, thisValue, args)
    var regs = frame ? frame.regs : denseArray(meta.registerCount)
    var code = metadata.bytecode

    function* run(start, end) {
      var pc = start
      while (pc < end) {
        var op = code[pc++]
        try {
          switch (op) {
            case OPCODES.NOP:
              break
            case OPCODES.ENTER_SCOPE: {
              var enterCount = code[pc++]
              var enterSlots = denseArray(enterCount)
              for (var enterIndex = 0; enterIndex < enterCount; enterIndex++) {
                enterSlots[enterIndex] = code[pc++]
              }
              env = createScopeEnv(meta, env, env.thisValue, env.args, enterSlots, null)
              break
            }
            case OPCODES.LEAVE_SCOPE:
              env = env.parent
              break
            case OPCODES.REPLACE_SCOPE: {
              var replaceCount = code[pc++]
              var replaceSlots = denseArray(replaceCount)
              for (var replaceIndex = 0; replaceIndex < replaceCount; replaceIndex++) {
                replaceSlots[replaceIndex] = code[pc++]
              }
              env = createScopeEnv(meta, env.parent, env.thisValue, env.args, replaceSlots, env)
              break
            }
            case OPCODES.LOAD_CONST:
              regs[code[pc++]] = metadata.constantPool[code[pc++]]
              break
            case OPCODES.LOAD_UNDEFINED:
              regs[code[pc++]] = undefined
              break
            case OPCODES.MOVE: {
              var moveDst = code[pc++]
              var moveSrc = code[pc++]
              regs[moveDst] = regs[moveSrc]
              break
            }
            case OPCODES.LOAD_SLOT: {
              var dst = code[pc++]
              var depth = code[pc++]
              var slot = code[pc++]
              regs[dst] = readSlot(resolveEnv(env, depth), slot)
              break
            }
            case OPCODES.INIT_SLOT: {
              var initDepth = code[pc++]
              var initSlot = code[pc++]
              var initSrc = code[pc++]
              writeSlot(resolveEnv(env, initDepth), initSlot, regs[initSrc], true)
              break
            }
            case OPCODES.STORE_SLOT: {
              var storeDepth = code[pc++]
              var storeSlot = code[pc++]
              var storeSrc = code[pc++]
              writeSlot(resolveEnv(env, storeDepth), storeSlot, regs[storeSrc], false, code[pc++])
              break
            }
            case OPCODES.LOAD_GLOBAL:
              regs[code[pc++]] = readGlobal(metadata.constantPool[code[pc++]])
              break
            case OPCODES.TYPEOF_GLOBAL:
              regs[code[pc++]] = typeofGlobal(metadata.constantPool[code[pc++]])
              break
            case OPCODES.STORE_GLOBAL:
              writeGlobal(metadata.constantPool[code[pc++]], regs[code[pc++]], code[pc++])
              break
            case OPCODES.LOAD_THIS:
              regs[code[pc++]] = env.thisValue
              break
            case OPCODES.LOAD_ARGUMENTS:
              regs[code[pc++]] = env.args
              break
            case OPCODES.GET_PROP: {
              var getDst = code[pc++]
              var getObj = regs[code[pc++]]
              var getProp = regs[code[pc++]]
              regs[getDst] = getObj[getProp]
              break
            }
            case OPCODES.SET_PROP: {
              var setDst = code[pc++]
              var setObj = regs[code[pc++]]
              var setProp = regs[code[pc++]]
              var setValue = regs[code[pc++]]
              regs[setDst] = setProperty(setObj, setProp, setValue, code[pc++])
              break
            }
            case OPCODES.DELETE_PROP: {
              var delDst = code[pc++]
              var delObj = regs[code[pc++]]
              var delProp = regs[code[pc++]]
              regs[delDst] = deleteProperty(delObj, delProp, code[pc++])
              break
            }
            case OPCODES.LOAD_NEW_TARGET:
              regs[code[pc++]] = newTarget
              break
            case OPCODES.BINARY: {
              var binaryDst = code[pc++]
              var left = regs[code[pc++]]
              var right = regs[code[pc++]]
              regs[binaryDst] = binary(code[pc++], left, right)
              break
            }
            case OPCODES.UNARY: {
              var unaryDst = code[pc++]
              var unaryValue = regs[code[pc++]]
              regs[unaryDst] = unary(code[pc++], unaryValue)
              break
            }
            case OPCODES.ABRUPT_JUMP: {
              var jumpTarget = code[pc++]
              var jumpDepth = code[pc++]
              if (jumpTarget < start || jumpTarget >= end) {
                return completion(JUMP, { target: jumpTarget, depth: jumpDepth })
              }
              env = unwindScope(env, jumpDepth)
              pc = jumpTarget
              break
            }
            case OPCODES.JUMP:
              pc = code[pc]
              break
            case OPCODES.JUMP_IF_FALSE: {
              var condition = regs[code[pc++]]
              var target = code[pc++]
              if (!condition) {
                pc = target
              }
              break
            }
            case OPCODES.JUMP_IF_NOT_NULLISH: {
              var nullishVal = regs[code[pc++]]
              var nullishTarget = code[pc++]
              if (nullishVal !== null && nullishVal !== undefined) {
                pc = nullishTarget
              }
              break
            }
            case OPCODES.TRY: {
              var tryStart = code[pc++]
              var catchStart = code[pc++]
              var finallyStart = code[pc++]
              var after = code[pc++]
              var catchDepth = code[pc++]
              var catchSlot = code[pc++]
              var tryEnd = catchStart !== after ? catchStart : (finallyStart !== after ? finallyStart : after)
              var catchEnd = finallyStart !== after ? finallyStart : after
              var savedEnv = env
              var tryCompletion = yield* syncFrame(run(tryStart, tryEnd))
              env = savedEnv
              if (tryCompletion.type === THROW && catchStart !== after) {
                if (catchSlot >= 0) {
                  env = createScopeEnv(meta, env, env.thisValue, env.args, [catchSlot], null)
                  writeSlot(resolveEnv(env, 0), catchSlot, tryCompletion.value, true)
                }
                tryCompletion = yield* syncFrame(run(catchStart, catchEnd))
                env = savedEnv
              }
              if (finallyStart !== after) {
                var finallyCompletion = yield* syncFrame(run(finallyStart, after))
                if (finallyCompletion.type !== NORMAL) tryCompletion = finallyCompletion
              }
              env = savedEnv
              if (tryCompletion.type === JUMP && tryCompletion.value.target >= start && tryCompletion.value.target < end) {
                env = unwindScope(env, tryCompletion.value.depth)
                pc = tryCompletion.value.target
                break
              }
              if (tryCompletion.type !== NORMAL) {
                return tryCompletion
              }
              pc = after
              break
            }
            case OPCODES.CALL: {
              var callDst = code[pc++]
              var callFn = regs[code[pc++]]
              var thisIndex = code[pc++]
              var argc = code[pc++]
              var argv = denseArray(argc)
              for (var i = 0; i < argc; i++) {
                argv[i] = regs[code[pc++]]
              }
              var receiver = thisIndex >= 0 ? regs[thisIndex] : undefined
              regs[callDst] = intrinsicReflectApply(callFn, receiver, argv)
              break
            }
            case OPCODES.NEW: {
              var newDst = code[pc++]
              var ctor = regs[code[pc++]]
              var newArgc = code[pc++]
              var newArgs = denseArray(newArgc)
              for (var j = 0; j < newArgc; j++) {
                newArgs[j] = regs[code[pc++]]
              }
              regs[newDst] = intrinsicReflectConstruct(ctor, newArgs)
              break
            }
            case OPCODES.AWAIT:
              throw new Error('await opcode cannot execute in generator function')
            case OPCODES.YIELD: {
              var yieldDst = code[pc++]
              var yieldSrc = code[pc++]
              var delegate = code[pc++]
              if (delegate) {
                var delegation = generatorDelegate(iteratorStart(regs[yieldSrc]))
                var packet = undefined
                while (true) {
                  packet = yield generatorResult(delegation.iterator.next(packet))
                  if (packet.type === 'delegate-error') throw packet.value
                  if (packet.type === 'delegate-done') {
                    if (delegation.type === RETURN) return completion(RETURN, packet.value)
                    regs[yieldDst] = packet.value
                    break
                  }
                }
              } else {
                var resume = yield generatorResult({ value: regs[yieldSrc], done: false })
                if (resume.type !== NORMAL) return resume
                regs[yieldDst] = resume.value
              }
              break
            }
            case OPCODES.MAKE_FUNCTION:
              regs[code[pc++]] = createClosure(code[pc++], env)
              break
            case OPCODES.RETURN:
              return completion(RETURN, regs[code[pc++]])
            case OPCODES.THROW:
              return completion(THROW, regs[code[pc++]])
            case OPCODES.ARRAY_NEW:
              regs[code[pc++]] = []
              break
            case OPCODES.OBJECT_NEW:
              regs[code[pc++]] = {}
              break
            case OPCODES.ARRAY_PUSH: {
              var arr = regs[code[pc++]]
              appendOwn(arr, regs[code[pc++]])
              break
            }
            case OPCODES.OBJECT_SET: {
              var obj = regs[code[pc++]]
              var key = regs[code[pc++]]
              obj[key] = regs[code[pc++]]
              break
            }
            default:
              throw new Error('Unknown opcode: ' + op + ' at pc ' + (pc - 1))
          }
        } catch (error) {
          return completion(THROW, error)
        }
      }

      return completion(NORMAL, undefined)
    }

    var result = yield* syncFrame(run(frame && meta.parameterEnd !== undefined ? meta.parameterEnd : meta.entry, meta.end))
    if (result.type === THROW) {
      throw result.value
    }
    return result.value
  }

  function* executeAsyncGenerator(functionId, parentEnv, thisValue, args, newTarget, frame) {
    var meta = metadata.functions[functionId]
    var env = frame ? frame.env : createEnv(meta, parentEnv, thisValue, args)
    var regs = frame ? frame.regs : denseArray(meta.registerCount)
    var code = metadata.bytecode

    function* run(start, end) {
      var pc = start
      while (pc < end) {
        var op = code[pc++]
        try {
          switch (op) {
            case OPCODES.NOP:
              break
            case OPCODES.ENTER_SCOPE: {
              var enterCount = code[pc++]
              var enterSlots = denseArray(enterCount)
              for (var enterIndex = 0; enterIndex < enterCount; enterIndex++) {
                enterSlots[enterIndex] = code[pc++]
              }
              env = createScopeEnv(meta, env, env.thisValue, env.args, enterSlots, null)
              break
            }
            case OPCODES.LEAVE_SCOPE:
              env = env.parent
              break
            case OPCODES.REPLACE_SCOPE: {
              var replaceCount = code[pc++]
              var replaceSlots = denseArray(replaceCount)
              for (var replaceIndex = 0; replaceIndex < replaceCount; replaceIndex++) {
                replaceSlots[replaceIndex] = code[pc++]
              }
              env = createScopeEnv(meta, env.parent, env.thisValue, env.args, replaceSlots, env)
              break
            }
            case OPCODES.LOAD_CONST:
              regs[code[pc++]] = metadata.constantPool[code[pc++]]
              break
            case OPCODES.LOAD_UNDEFINED:
              regs[code[pc++]] = undefined
              break
            case OPCODES.MOVE: {
              var moveDst = code[pc++]
              var moveSrc = code[pc++]
              regs[moveDst] = regs[moveSrc]
              break
            }
            case OPCODES.LOAD_SLOT: {
              var dst = code[pc++]
              var depth = code[pc++]
              var slot = code[pc++]
              regs[dst] = readSlot(resolveEnv(env, depth), slot)
              break
            }
            case OPCODES.INIT_SLOT: {
              var initDepth = code[pc++]
              var initSlot = code[pc++]
              var initSrc = code[pc++]
              writeSlot(resolveEnv(env, initDepth), initSlot, regs[initSrc], true)
              break
            }
            case OPCODES.STORE_SLOT: {
              var storeDepth = code[pc++]
              var storeSlot = code[pc++]
              var storeSrc = code[pc++]
              writeSlot(resolveEnv(env, storeDepth), storeSlot, regs[storeSrc], false, code[pc++])
              break
            }
            case OPCODES.LOAD_GLOBAL:
              regs[code[pc++]] = readGlobal(metadata.constantPool[code[pc++]])
              break
            case OPCODES.TYPEOF_GLOBAL:
              regs[code[pc++]] = typeofGlobal(metadata.constantPool[code[pc++]])
              break
            case OPCODES.STORE_GLOBAL:
              writeGlobal(metadata.constantPool[code[pc++]], regs[code[pc++]], code[pc++])
              break
            case OPCODES.LOAD_THIS:
              regs[code[pc++]] = env.thisValue
              break
            case OPCODES.LOAD_ARGUMENTS:
              regs[code[pc++]] = env.args
              break
            case OPCODES.GET_PROP: {
              var getDst = code[pc++]
              var getObj = regs[code[pc++]]
              var getProp = regs[code[pc++]]
              regs[getDst] = getObj[getProp]
              break
            }
            case OPCODES.SET_PROP: {
              var setDst = code[pc++]
              var setObj = regs[code[pc++]]
              var setProp = regs[code[pc++]]
              var setValue = regs[code[pc++]]
              regs[setDst] = setProperty(setObj, setProp, setValue, code[pc++])
              break
            }
            case OPCODES.DELETE_PROP: {
              var delDst = code[pc++]
              var delObj = regs[code[pc++]]
              var delProp = regs[code[pc++]]
              regs[delDst] = deleteProperty(delObj, delProp, code[pc++])
              break
            }
            case OPCODES.LOAD_NEW_TARGET:
              regs[code[pc++]] = newTarget
              break
            case OPCODES.BINARY: {
              var binaryDst = code[pc++]
              var left = regs[code[pc++]]
              var right = regs[code[pc++]]
              regs[binaryDst] = binary(code[pc++], left, right)
              break
            }
            case OPCODES.UNARY: {
              var unaryDst = code[pc++]
              var unaryValue = regs[code[pc++]]
              regs[unaryDst] = unary(code[pc++], unaryValue)
              break
            }
            case OPCODES.ABRUPT_JUMP: {
              var jumpTarget = code[pc++]
              var jumpDepth = code[pc++]
              if (jumpTarget < start || jumpTarget >= end) {
                return completion(JUMP, { target: jumpTarget, depth: jumpDepth })
              }
              env = unwindScope(env, jumpDepth)
              pc = jumpTarget
              break
            }
            case OPCODES.JUMP:
              pc = code[pc]
              break
            case OPCODES.JUMP_IF_FALSE: {
              var condition = regs[code[pc++]]
              var target = code[pc++]
              if (!condition) {
                pc = target
              }
              break
            }
            case OPCODES.JUMP_IF_NOT_NULLISH: {
              var nullishVal = regs[code[pc++]]
              var nullishTarget = code[pc++]
              if (nullishVal !== null && nullishVal !== undefined) {
                pc = nullishTarget
              }
              break
            }
            case OPCODES.TRY: {
              var tryStart = code[pc++]
              var catchStart = code[pc++]
              var finallyStart = code[pc++]
              var after = code[pc++]
              var catchDepth = code[pc++]
              var catchSlot = code[pc++]
              var tryEnd = catchStart !== after ? catchStart : (finallyStart !== after ? finallyStart : after)
              var catchEnd = finallyStart !== after ? finallyStart : after
              var savedEnv = env
              var tryCompletion = yield* syncFrame(run(tryStart, tryEnd))
              env = savedEnv
              if (tryCompletion.type === THROW && catchStart !== after) {
                if (catchSlot >= 0) {
                  env = createScopeEnv(meta, env, env.thisValue, env.args, [catchSlot], null)
                  writeSlot(resolveEnv(env, 0), catchSlot, tryCompletion.value, true)
                }
                tryCompletion = yield* syncFrame(run(catchStart, catchEnd))
                env = savedEnv
              }
              if (finallyStart !== after) {
                var finallyCompletion = yield* syncFrame(run(finallyStart, after))
                if (finallyCompletion.type !== NORMAL) tryCompletion = finallyCompletion
              }
              env = savedEnv
              if (tryCompletion.type === JUMP && tryCompletion.value.target >= start && tryCompletion.value.target < end) {
                env = unwindScope(env, tryCompletion.value.depth)
                pc = tryCompletion.value.target
                break
              }
              if (tryCompletion.type !== NORMAL) {
                return tryCompletion
              }
              pc = after
              break
            }
            case OPCODES.CALL: {
              var callDst = code[pc++]
              var callFn = regs[code[pc++]]
              var thisIndex = code[pc++]
              var argc = code[pc++]
              var argv = denseArray(argc)
              for (var i = 0; i < argc; i++) {
                argv[i] = regs[code[pc++]]
              }
              var receiver = thisIndex >= 0 ? regs[thisIndex] : undefined
              regs[callDst] = intrinsicReflectApply(callFn, receiver, argv)
              break
            }
            case OPCODES.NEW: {
              var newDst = code[pc++]
              var ctor = regs[code[pc++]]
              var newArgc = code[pc++]
              var newArgs = denseArray(newArgc)
              for (var j = 0; j < newArgc; j++) {
                newArgs[j] = regs[code[pc++]]
              }
              regs[newDst] = intrinsicReflectConstruct(ctor, newArgs)
              break
            }
            case OPCODES.AWAIT: {
              var awaitDst = code[pc++]
              var awaited = yield completion('await', regs[code[pc++]])
              if (awaited.type !== NORMAL) return awaited
              regs[awaitDst] = awaited.value
              break
            }
            case OPCODES.YIELD: {
              var yieldDst = code[pc++]
              var yieldSrc = code[pc++]
              var delegate = code[pc++]
              var resume = yield completion(delegate ? 'delegate' : 'yield', regs[yieldSrc])
              if (resume.type !== NORMAL) return resume
              regs[yieldDst] = resume.value
              break
            }
            case OPCODES.MAKE_FUNCTION:
              regs[code[pc++]] = createClosure(code[pc++], env)
              break
            case OPCODES.RETURN: {
              // Only an explicit return expression awaits its value. The
              // compiler ends each function with an implicit undefined return.
              var returned = regs[code[pc++]]
              if (pc === meta.end && returned === undefined) return completion(RETURN, undefined)
              return yield completion(RETURN, returned)
            }
            case OPCODES.THROW:
              return completion(THROW, regs[code[pc++]])
            case OPCODES.ARRAY_NEW:
              regs[code[pc++]] = []
              break
            case OPCODES.OBJECT_NEW:
              regs[code[pc++]] = {}
              break
            case OPCODES.ARRAY_PUSH: {
              var arr = regs[code[pc++]]
              appendOwn(arr, regs[code[pc++]])
              break
            }
            case OPCODES.OBJECT_SET: {
              var obj = regs[code[pc++]]
              var key = regs[code[pc++]]
              obj[key] = regs[code[pc++]]
              break
            }
            default:
              throw new Error('Unknown opcode: ' + op + ' at pc ' + (pc - 1))
          }
        } catch (error) {
          return completion(THROW, error)
        }
      }

      return completion(NORMAL, undefined)
    }

    var result = yield* syncFrame(run(frame && meta.parameterEnd !== undefined ? meta.parameterEnd : meta.entry, meta.end))
    if (result.type === THROW) {
      throw result.value
    }
    return result.value
  }

  function executeEntryFunction() {
    var entryMeta = metadata.functions[metadata.entryFunctionId]
    var entryThis = entryMeta.module ? undefined : globalObject
    if (entryMeta.async) {
      if (entryMeta.generator) throw new Error('The module entry cannot be a generator')
      // Top-level await makes the whole module evaluation asynchronous. This
      // is the only promise boundary, matching the wrapper used for closures.
      return (async function() {
        var task = syncFrame(executeAsync(metadata.entryFunctionId, null, entryThis, []))
        var step = task.next()
        while (!step.done) {
          var value
          try { value = await step.value }
          catch (error) { step = task.throw(error); continue }
          step = task.next(value)
        }
        return step.value
      })()
    } else {
      return executeSync(metadata.entryFunctionId, null, entryThis, [])
    }
  }

  return executeEntryFunction()
}
`
}
