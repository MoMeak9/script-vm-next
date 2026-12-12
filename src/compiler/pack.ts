import { JS_PREAMBLE } from './constants'
import { generateRuntimeSource } from './runtime-gen'
import { serializeArtifact } from './artifact-serialization'
import { analyzeRuntimeRequirements } from './runtime-requirements'
import { escapeLineSeparators, jsString } from './escape'
import { exportNameSyntax } from './target'
import type { ImportAttributes, ProgramArtifact, RuntimeMode } from './types'

function attributeText(attributes?: ImportAttributes): string {
  if (!attributes) return ''
  const entries = Object.entries(attributes)
  if (!entries.length) return ''
  return ` with { ${entries.map(([key, value]) => `${jsString(key)}: ${jsString(value)}`).join(', ')} }`
}

function wrapAsESM(invocation: string, exportNames: string[], asyncEntry: boolean): string {
  const names = [...new Set(exportNames)]
  const lines = names.map((_, index) => `let __vm_export_${index};`)
  lines.push('var __vm_result;')
  lines.push('function __vm_sync(value) {')
  lines.push('  if (__vm_result) {')
  for (const [index, name] of names.entries()) {
    lines.push(`    __vm_export_${index} = __vm_result[${jsString(name)}];`)
  }
  lines.push('  }', '  return value;', '}')
  lines.push(`__vm_result = ${asyncEntry ? 'await ' : ''}${invocation};`, '__vm_sync();')
  for (const [index, name] of names.entries()) {
    // String export names also cover reserved words and arbitrary aliases.
    lines.push(`export { __vm_export_${index} as ${exportNameSyntax(name)} };`)
  }
  return lines.join('\n')
}

/** Native declarations run in lockstep with the VM generator. A callback can
 * therefore read an earlier export while a later one is still in its TDZ. */
function wrapAsInstanceESM(
  invocation: string, exportNames: string[], instance: NonNullable<ProgramArtifact['moduleInstance']>,
): string {
  const { functionExports, varExports, lexicalExports, linkedFunctions } = instance
  const bindings = new Map(exportNames.map((name, i) => [name, `__vm_export_${i}`]))
  const binding = (name: string) => bindings.get(name)!
  const functionSlots = new Map(linkedFunctions.map(([name], index) => [name, index]))
  const read = (name: string) => `__vm_result[${jsString(name)}]`
  const primary = new Map<string, string>()
  for (const group of [...lexicalExports, ...linkedFunctions]) {
    for (const name of group) primary.set(name, group[0])
  }
  const lines = ['var __vm_result, __vm_instance, __vm_ready = 0;']
  if (instance.awaitable) lines.push('function __vm_AwaitRecord(value) { this.value = value }')
  if (linkedFunctions.length) {
    // Keep the function captured by a cyclic importer identical to the one
    // seen inside the VM. Reassigning the export must not retarget old calls.
    lines.push('var __vm_implementations, __vm_wrappers, __vm_apply, __vm_construct;',
      'function __vm_link(index, impl) {',
      '  var fn = __vm_wrappers[index];',
      '  __vm_implementations[index] = impl;',
      "  Object.defineProperty(fn, 'name', { value: impl.name, configurable: true });",
      "  Object.defineProperty(fn, 'length', { value: impl.length, configurable: true });",
      '  return fn;',
      '}')
  }
  lines.push('function __vm_instantiate() {', '  if (__vm_instance) return;')
  if (linkedFunctions.length) {
    lines.push('  __vm_implementations = Object.create(null);',
      `  __vm_wrappers = [${linkedFunctions.map(([name]) => binding(name)).join(', ')}];`,
      '  __vm_apply = Reflect.apply; __vm_construct = Reflect.construct;')
  }
  lines.push(`  __vm_instance = ${invocation};`, '  __vm_result = __vm_instance.namespace;')
  if (linkedFunctions.length) lines.push('  __vm_wrappers = undefined;')
  const hoisted = [...varExports, ...functionExports.filter(name => !primary.has(name))]
  for (const name of hoisted) lines.push(`  ${binding(name)} = ${read(name)};`)
  lines.push('}', 'function __vm_sync(value) {', '  if (__vm_result) {')
  for (const name of [...hoisted, ...linkedFunctions.map(group => group[0])]) {
    lines.push(`    ${binding(name)} = ${read(name)};`)
  }
  for (const [index, [name]] of lexicalExports.entries()) {
    lines.push(`    if (__vm_ready > ${index}) ${binding(name)} = ${read(name)};`)
  }
  lines.push('  }', '  return value;', '}')
  for (const name of varExports) lines.push(`var ${binding(name)};`)
  for (const name of functionExports) {
    if (primary.has(name) && primary.get(name) !== name) continue
    const slot = functionSlots.get(name)
    const target = slot === undefined ? binding(name) : `__vm_implementations[${slot}]`
    const apply = linkedFunctions.length ? '__vm_apply' : 'Reflect.apply'
    const construct = linkedFunctions.length ? '__vm_construct' : 'Reflect.construct'
    lines.push(`function ${binding(name)}() {`, '  __vm_instantiate();',
      `  return new.target ? ${construct}(${target}, arguments, new.target) : ${apply}(${target}, this, arguments);`, '}')
  }
  lines.push('__vm_instantiate();')
  if (instance.awaitable) {
    // A top-level await yields a marker; settle it and resume synchronously in
    // the same job, so the next native export declaration is published before
    // any user microtask can observe it.
    const advance = () => [
      'var __vm_pending = __vm_instance.evaluate.next();',
      'while (__vm_pending instanceof __vm_AwaitRecord) {',
      '  var __vm_value, __vm_threw = false, __vm_error;',
      '  try { __vm_value = await __vm_pending.value; }',
      '  catch (error) { __vm_threw = true; __vm_error = error; }',
      '  __vm_pending = __vm_threw ? __vm_instance.evaluate.throw(__vm_error) : __vm_instance.evaluate.next(__vm_value);',
      '}',
    ]
    for (const [index, [name]] of lexicalExports.entries()) {
      lines.push(...advance(), `let ${binding(name)} = __vm_pending;`, `__vm_ready = ${index + 1};`)
    }
    if (lexicalExports.length) lines.push('__vm_pending = __vm_instance.evaluate.next();')
    else lines.push('var __vm_pending = __vm_instance.evaluate.next();')
    lines.push('while (__vm_pending instanceof __vm_AwaitRecord) {',
      '  var __vm_value, __vm_threw = false, __vm_error;',
      '  try { __vm_value = await __vm_pending.value; }',
      '  catch (error) { __vm_threw = true; __vm_error = error; }',
      '  __vm_pending = __vm_threw ? __vm_instance.evaluate.throw(__vm_error) : __vm_instance.evaluate.next(__vm_value);',
      '}')
  } else {
    for (const [index, [name]] of lexicalExports.entries()) {
      lines.push(`let ${binding(name)} = __vm_instance.evaluate();`, `__vm_ready = ${index + 1};`)
    }
    lines.push('__vm_instance.evaluate();')
  }
  for (const name of exportNames) {
    lines.push(`export { ${binding(primary.get(name) ?? name)} as ${exportNameSyntax(name)} };`)
  }
  return lines.join('\n')
}

function wrapAsCJS(invocation: string, exportNames: string[]): string {
  const lines = [`var __vm_result = ${invocation};`]
  if (exportNames.length === 1 && exportNames[0] === 'default') {
    lines.push("module.exports = __vm_result['default'];")
  } else {
    lines.push('module.exports = __vm_result;')
  }
  return lines.join('\n')
}

/**
 * Bind the shared interpreter after checking that it was assembled with every
 * capability this program needs; a missing capability fails before execution.
 */
function sharedRuntimeBinding(artifact: ProgramArtifact): string {
  return `var __scriptvmRun = (function(run, capabilities, needed) {
  if (capabilities) {
    var missing = [];
    ['opcodes', 'binaryOperators', 'unaryOperators', 'intrinsics', 'functionKinds'].forEach(function(key) {
      needed[key].forEach(function(value) { if (capabilities[key].indexOf(value) < 0) missing.push(key + ':' + value); });
    });
    if (needed.needsArguments && !capabilities.needsArguments) missing.push('arguments');
    if (missing.length) throw new Error('script-vm-next shared runtime is missing capabilities: ' + missing.join(', ') + '. Regenerate it with the requirements of every module.');
  }
  return run;
})(__vm_runtime_run, __vm_runtime_capabilities(), ${escapeLineSeparators(JSON.stringify(analyzeRuntimeRequirements(artifact)))});`
}

/**
 * `import()` inside the VM. Literal specifiers from compileModule are spelled
 * out as native `import("…")` calls so host bundlers can analyze and rewrite
 * them; other values fall back to a dynamic `import(value)`.
 */
function dynamicImportFunction(artifact: ProgramArtifact): string {
  const requirements = analyzeRuntimeRequirements(artifact)
  if (!requirements.needsDynamicImport) return ''
  const dispatch = (options: string) => {
    const cases = (artifact.hostModule?.dynamicImports ?? [])
      .map(specifier => `case ${jsString(specifier)}: return import(${jsString(specifier)}${options});`)
    return `switch (s) { ${cases.join(' ')} } return import(s${options});`
  }
  const withOptions = requirements.intrinsics.includes('@script-vm/intrinsic/ImportWithOptions')
  const plain = !withOptions || requirements.intrinsics.includes('@script-vm/intrinsic/DynamicImport')
  const optionsBranch = withOptions ? `if (arguments.length > 1) { ${dispatch(', options')} }` : ''
  return `, function(s, options) { ${optionsBranch} ${plain ? dispatch('') : ''} }`
}

export function packArtifact(
  artifact: ProgramArtifact, runtimeMode: RuntimeMode = 'auto', stripMetadata = false,
): string {
  const runtime = artifact.sharedRuntime ? sharedRuntimeBinding(artifact) : generateRuntimeSource(artifact, runtimeMode)
  const metadata = serializeArtifact(artifact, stripMetadata)
  // The private bridge exists only in this VM's global lookup. A Proxy keeps
  // ordinary global reads/writes on the host, without publishing the bridge or
  // allowing two separately compiled modules to overwrite each other's hook.
  const scope = artifact.notifyIdentifier
    ? `var __vm_bridge = function(value) { return __vm_notify(value); };
${artifact.moduleInstance?.linkedFunctions.length ? '__vm_bridge.link = __vm_link;' : ''}
__vm_bridge.Object = Object;
__vm_bridge.Promise = Promise;
__vm_bridge.Proxy = Proxy;
__vm_bridge.TypeError = TypeError;
// Module namespace exotic objects (ECMA-262): sorted export names plus
// @@toStringTag, non-configurable writable data properties that read the live
// bindings (TDZ included), no writes, no deletion of exports. The target holds
// matching properties so the Proxy invariants accept these descriptors.
__vm_bridge.namespace = (function(Object, Proxy, Reflect, toStringTag) {
  var hasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
  return function(bindings) {
    var names = Object.keys(bindings).sort();
    var target = Object.create(null);
    for (var i = 0; i < names.length; i++) Object.defineProperty(target, names[i], { value: undefined, writable: true, enumerable: true, configurable: false });
    Object.defineProperty(target, toStringTag, { value: 'Module' });
    Object.preventExtensions(target);
    var exported = function(key) { return typeof key === 'string' && hasOwn(bindings, key); };
    var current = function(key) {
      var value = bindings[key];
      Object.defineProperty(target, key, { value: value });
      return { value: value, writable: true, enumerable: true, configurable: false };
    };
    return new Proxy(target, {
      get: function(object, key) { return exported(key) ? bindings[key] : Reflect.get(object, key); },
      set: function() { return false; },
      has: function(object, key) { return exported(key) || Reflect.has(object, key); },
      deleteProperty: function(object, key) { return exported(key) ? false : Reflect.deleteProperty(object, key); },
      getOwnPropertyDescriptor: function(object, key) {
        if (!exported(key)) return Reflect.getOwnPropertyDescriptor(object, key);
        return current(key);
      },
      defineProperty: function(object, key, descriptor) {
        if (!exported(key)) return Reflect.defineProperty(object, key, descriptor);
        var existing = current(key);
        if (descriptor.configurable === true || descriptor.enumerable === false || descriptor.writable === false) return false;
        if ('get' in descriptor || 'set' in descriptor) return false;
        return !('value' in descriptor) || Object.is(descriptor.value, existing.value);
      },
      ownKeys: function() { return names.concat([toStringTag]); }
    });
  };
})(Object, Proxy, Reflect, Symbol.toStringTag);
__vm_bridge.meta = ${artifact.hostModule?.importMeta ? 'import.meta' : 'undefined'};
${artifact.moduleInstance?.awaitable ? '__vm_bridge.await = function(value) { return new __vm_AwaitRecord(value); };' : ''}
// Namespace variables stay live: host bundle cycles may initialize them after this wrapper.
__vm_bridge.imports = [];
${(artifact.hostImports ?? []).map((_, index) => `Object.defineProperty(__vm_bridge.imports, ${index}, { get: function() { return __vm_import_${index}; } });`).join('\n')}
var __vm_hasGlobal = Reflect.has, __vm_getGlobal = Reflect.get, __vm_ReferenceError = ReferenceError;
__vm_bridge.getGlobal = function(name, allowMissing) {
  if (__vm_hasGlobal(__vm_global, name)) return __vm_getGlobal(__vm_global, name);
  if (!allowMissing) throw new __vm_ReferenceError(name + ' is not defined');
};
var __vm_scope = new Proxy(__vm_global, { get: function(target, key) {
  if (key === ${jsString(artifact.notifyIdentifier!)}) return __vm_bridge;
  return __vm_getGlobal(target, key);
}, has: function(target, key) {
  return key === ${jsString(artifact.notifyIdentifier!)} || __vm_hasGlobal(target, key);
} });`
    : 'var __vm_scope = __vm_global;'
  const invocation = `(function(__vm_notify){${JS_PREAMBLE}
__vm_global.require = typeof require !== 'undefined' ? require : __vm_global.require;
__vm_global.module = typeof module !== 'undefined' ? module : __vm_global.module;
__vm_global.exports = typeof exports !== 'undefined' ? exports : __vm_global.exports;
${scope}
${runtime}
return __scriptvmRun(${metadata}, __vm_scope${dynamicImportFunction(artifact)});
})(${artifact.format === 'esm' ? '__vm_sync' : 'function(value) { return value; }'})`

  if (artifact.format === 'esm') {
    // The shared runtime is requested first: it has no dependencies, so it is
    // evaluated before any module of this program's graph can call into it.
    const runtimeImport = artifact.sharedRuntime
      ? [`import { __scriptvmRun as __vm_runtime_run, __scriptvmCapabilities as __vm_runtime_capabilities } from ${jsString(artifact.sharedRuntime.specifier)};`]
      : []
    const imports = (artifact.hostImports ?? []).flatMap(({ source, names, attributes }, index) => [
      `import * as __vm_import_${index} from ${jsString(source)}${attributeText(attributes)};`,
      // Namespace property reads alone do not validate missing named exports.
      // Native import declarations preserve the link-time SyntaxError contract.
      ...names.map((name, position) =>
        `import { ${exportNameSyntax(name)} as __vm_check_${index}_${position} } from ${jsString(source)}${attributeText(attributes)};`),
    ])
    const hostExports = artifact.hostExports ?? []
    const delegated = new Set(hostExports.map(item => item.exported))
    const forwards = hostExports.map(({ exported, source, imported, namespace, attributes }) => namespace
      ? `export * as ${exportNameSyntax(exported)} from ${jsString(source)}${attributeText(attributes)};`
      : `export { ${exportNameSyntax(imported)} as ${exportNameSyntax(exported)} } from ${jsString(source)}${attributeText(attributes)};`)
    const stars = (artifact.hostStarExports ?? []).map(({ source, attributes }) =>
      `export * from ${jsString(source)}${attributeText(attributes)};`)
    const local = artifact.exportNames.filter(name => !delegated.has(name))
    const body = artifact.moduleInstance
      ? wrapAsInstanceESM(invocation, local, artifact.moduleInstance)
      : wrapAsESM(invocation, local, Boolean(artifact.functions[artifact.entryFunctionId]?.async))
    // Never executed: lets host HMR analysis see this module's import.meta.hot use.
    const hot = (artifact.hostModule?.hotMarkers ?? []).map(marker => `if (false) { ${marker}; }`)
    return [...runtimeImport, ...imports, ...forwards, ...stars, body, ...hot].join('\n')
  }
  if (artifact.format === 'cjs') {
    return wrapAsCJS(invocation, artifact.exportNames)
  }
  return invocation
}
