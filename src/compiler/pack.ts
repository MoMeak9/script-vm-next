import { JS_PREAMBLE } from './constants'
import { generateRuntimeSource } from './runtime-gen'
import { serializeArtifact } from './artifact-serialization'
import { analyzeRuntimeRequirements } from './runtime-requirements'
import type { ProgramArtifact, RuntimeMode } from './types'

function wrapAsESM(invocation: string, exportNames: string[]): string {
  const names = [...new Set(exportNames)]
  const lines = names.map((_, index) => `let __vm_export_${index};`)
  lines.push('var __vm_result;')
  lines.push('function __vm_sync(value) {')
  lines.push('  if (__vm_result) {')
  for (const [index, name] of names.entries()) {
    lines.push(`    __vm_export_${index} = __vm_result[${JSON.stringify(name)}];`)
  }
  lines.push('  }', '  return value;', '}')
  lines.push(`__vm_result = ${invocation};`, '__vm_sync();')
  for (const [index, name] of names.entries()) {
    // String export names also cover reserved words and arbitrary aliases.
    lines.push(`export { __vm_export_${index} as ${JSON.stringify(name)} };`)
  }
  return lines.join('\n')
}

/**
 * ESM wrapper for the module instance protocol. Native ESM initializes function
 * declarations (and `var` as undefined) during instantiation, before any module
 * in a cycle evaluates. Exported functions start as hoisted trampolines that
 * instantiate the VM on first use and are then rebound to the VM functions;
 * lexical exports stay in their temporal dead zone until evaluation.
 */
function wrapAsInstanceESM(
  invocation: string, exportNames: string[], instance: NonNullable<ProgramArtifact['moduleInstance']>,
): string {
  const names = [...new Set(exportNames)]
  const functions = new Set(instance.functionExports)
  const vars = new Set(instance.varExports)
  const binding = (index: number) => `__vm_export_${index}`
  const read = (name: string) => `__vm_result[${JSON.stringify(name)}]`
  const lines = ['var __vm_result, __vm_instance, __vm_evaluated;']
  lines.push('function __vm_instantiate() {', '  if (__vm_instance) return;')
  lines.push(`  __vm_instance = ${invocation};`, '  __vm_result = __vm_instance.namespace;')
  for (const [index, name] of names.entries()) {
    if (functions.has(name)) lines.push(`  ${binding(index)} = ${read(name)};`)
  }
  lines.push('}')
  lines.push('function __vm_sync(value) {', '  if (__vm_evaluated) {')
  for (const [index, name] of names.entries()) lines.push(`    ${binding(index)} = ${read(name)};`)
  lines.push('  }', '  return value;', '}')
  for (const [index, name] of names.entries()) {
    if (functions.has(name)) {
      // Only reachable before instantiation; afterwards the binding holds the
      // VM function itself, so identity matches after the first call.
      lines.push(`function ${binding(index)}() {`, '  __vm_instantiate();',
        `  return new.target ? Reflect.construct(${binding(index)}, arguments, new.target) : Reflect.apply(${binding(index)}, this, arguments);`, '}')
    } else {
      lines.push(`${vars.has(name) ? 'var' : 'let'} ${binding(index)};`)
    }
  }
  lines.push('__vm_instantiate();', '__vm_instance.evaluate();', '__vm_evaluated = true;', '__vm_sync();')
  for (const [index, name] of names.entries()) {
    lines.push(`export { ${binding(index)} as ${JSON.stringify(name)} };`)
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
})(__vm_runtime_run, __vm_runtime_capabilities(), ${JSON.stringify(analyzeRuntimeRequirements(artifact))});`
}

/**
 * `import()` inside the VM. Literal specifiers from compileModule are spelled
 * out as native `import("…")` calls so host bundlers can analyze and rewrite
 * them; other values fall back to a dynamic `import(value)`.
 */
function dynamicImportFunction(artifact: ProgramArtifact): string {
  const cases = (artifact.hostModule?.dynamicImports ?? [])
    .map(specifier => `case ${JSON.stringify(specifier)}: return import(${JSON.stringify(specifier)});`)
  return `function(s) { switch (s) { ${cases.join(' ')} } return import(s); }`
}

export function packArtifact(artifact: ProgramArtifact, runtimeMode: RuntimeMode = 'auto', stripMetadata = false): string {
  const runtime = artifact.sharedRuntime ? sharedRuntimeBinding(artifact) : generateRuntimeSource(artifact, runtimeMode)
  const metadata = serializeArtifact(artifact, stripMetadata)
  // The private bridge exists only in this VM's global lookup. A Proxy keeps
  // ordinary global reads/writes on the host, without publishing the bridge or
  // allowing two separately compiled modules to overwrite each other's hook.
  const scope = artifact.notifyIdentifier
    ? `var __vm_bridge = function(value) { return __vm_notify(value); };
__vm_bridge.Object = Object;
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
__vm_bridge.imports = [${(artifact.hostImports ?? []).map((_, index) => `__vm_import_${index}`).join(', ')}];
var __vm_hasGlobal = Reflect.has, __vm_getGlobal = Reflect.get, __vm_ReferenceError = ReferenceError;
__vm_bridge.getGlobal = function(name, allowMissing) {
  if (__vm_hasGlobal(__vm_global, name)) return __vm_getGlobal(__vm_global, name);
  if (!allowMissing) throw new __vm_ReferenceError(name + ' is not defined');
};
var __vm_scope = new Proxy(__vm_global, { get: function(target, key) {
  if (key === ${JSON.stringify(artifact.notifyIdentifier)}) return __vm_bridge;
  if (key === '__vm_import' && __vm_dynamicImport) return __vm_dynamicImport;
  return __vm_getGlobal(target, key);
}, has: function(target, key) {
  return key === ${JSON.stringify(artifact.notifyIdentifier)} || key === '__vm_import' && Boolean(__vm_dynamicImport) || __vm_hasGlobal(target, key);
} });`
    : 'var __vm_scope = __vm_global;'
  const invocation = `(function(__vm_notify){${JS_PREAMBLE}
__vm_global.require = typeof require !== 'undefined' ? require : __vm_global.require;
__vm_global.module = typeof module !== 'undefined' ? module : __vm_global.module;
__vm_global.exports = typeof exports !== 'undefined' ? exports : __vm_global.exports;
${analyzeRuntimeRequirements(artifact).needsDynamicImport
    // A module scope keeps its own hook, so modules resolve relative to themselves.
    ? artifact.notifyIdentifier
      ? `var __vm_dynamicImport = ${dynamicImportFunction(artifact)};`
      : `__vm_global.__vm_import = ${dynamicImportFunction(artifact)};`
    : 'var __vm_dynamicImport;'}
${scope}
${runtime}
return __scriptvmRun(${metadata}, __vm_scope);
})(${artifact.format === 'esm' ? '__vm_sync' : 'function(value) { return value; }'})`

  if (artifact.format === 'esm') {
    // The shared runtime is requested first: it has no dependencies, so it is
    // evaluated before any module of this program's graph can call into it.
    const runtimeImport = artifact.sharedRuntime
      ? [`import { __scriptvmRun as __vm_runtime_run, __scriptvmCapabilities as __vm_runtime_capabilities } from ${JSON.stringify(artifact.sharedRuntime.specifier)};`]
      : []
    const imports = (artifact.hostImports ?? []).flatMap(({ source, names }, index) => [
      `import * as __vm_import_${index} from ${JSON.stringify(source)};`,
      // Namespace property reads alone do not validate missing named exports.
      // Native import declarations preserve the link-time SyntaxError contract.
      ...names.map((name, position) => `import { ${JSON.stringify(name)} as __vm_check_${index}_${position} } from ${JSON.stringify(source)};`),
    ])
    const hostExports = artifact.hostExports ?? []
    const delegated = new Set(hostExports.map(item => item.exported))
    const forwards = hostExports.map(({ exported, source, imported, namespace }) => namespace
      ? `export * as ${JSON.stringify(exported)} from ${JSON.stringify(source)};`
      : `export { ${JSON.stringify(imported)} as ${JSON.stringify(exported)} } from ${JSON.stringify(source)};`)
    const stars = (artifact.hostStarExports ?? []).map(source => `export * from ${JSON.stringify(source)};`)
    const local = artifact.exportNames.filter(name => !delegated.has(name))
    const body = artifact.moduleInstance
      ? wrapAsInstanceESM(invocation, local, artifact.moduleInstance)
      : wrapAsESM(invocation, local)
    // Never executed: lets host HMR analysis see this module's import.meta.hot use.
    const hot = (artifact.hostModule?.hotMarkers ?? []).map(marker => `if (false) { ${marker}; }`)
    return [...runtimeImport, ...imports, ...forwards, ...stars, body, ...hot].join('\n')
  }
  if (artifact.format === 'cjs') {
    return wrapAsCJS(invocation, artifact.exportNames)
  }
  return invocation
}
