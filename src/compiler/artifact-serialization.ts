import type { ProgramArtifact } from './types'
import { escapeLineSeparators, jsString } from './escape'

function serializeConstant(value: unknown): string {
  if (value === undefined) return '(void 0)'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '(0/0)'
    if (value === Infinity) return '(1/0)'
    if (value === -Infinity) return '(-1/0)'
    if (Object.is(value, -0)) return '-0'
  }
  if (typeof value === 'bigint') return `${value}n`
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    return typeof value === 'string' ? jsString(value) : JSON.stringify(value)
  }
  throw new TypeError(`Unsupported constant pool value: ${typeof value}`)
}

/** Only the interpreter consumes this projection. Keep the full artifact for
 * validation, module wrapping and callers inspecting the compiler result. */
function runtimeMetadata({ bytecode, functions, entryFunctionId }: ProgramArtifact) {
  return {
    bytecode,
    functions: functions.map(({ id: _id, params: _params, slotNames, ...fn }) => ({
      ...fn,
      // createEnv initializes these slots before any instruction runs. Other
      // names can appear in TDZ or const errors. Keep the slot indices stable
      // and the separate Function.name intact, even for hoisted declarations.
      slotNames: slotNames.map((name, i) => {
        const kind = fn.slotKinds[i]
        return kind === 'var' || kind === 'param' || kind === 'function' ? '' : name
      }),
    })),
    entryFunctionId,
  }
}

/** JSON cannot preserve non-finite numbers, negative zero or undefined.
 * Emit only primitive literals/constant expressions in the generated program;
 * keep structural metadata in JSON and never interpret string constants as code.
 */
export function serializeArtifact(artifact: ProgramArtifact, stripMetadata = false): string {
  // The manifest is a compiler/reporting artifact. The selected interpreter does
  // not need to carry its own capability list into every generated program.
  const { constantPool, runtimeRequirements: _requirements, sourcePositions: _positions, sharedRuntime: _shared, hostModule: _host, ...metadata } = artifact
  const serialized = escapeLineSeparators(JSON.stringify(stripMetadata ? runtimeMetadata(artifact) : metadata))
  return `${serialized.slice(0, -1)},"constantPool":[${constantPool.map(serializeConstant).join(',')}]}`
}
