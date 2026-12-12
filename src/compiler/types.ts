import type { SlotKind } from './ir'
import type { OpcodeName } from '../runtime/opcodes'

export type ModuleFormat = 'iife' | 'esm' | 'cjs'
export type RuntimeMode = 'auto' | 'full'

/** An ECMAScript edition such as `'es2015'`, `'es2022'`, or the number 2022. */
export type EcmaTarget = number | string

/** Static import attributes; only `{ type: 'json' }` has a native loader. */
export type ImportAttributes = Record<string, string>

/** Host facts a deployed program depends on, reported separately by kind. */
export interface EnvironmentReport {
  /** The requested deployment target that accepted the generated program. */
  target: { edition: number; label: string }
  /** Minimum ECMAScript edition of the generated JavaScript. */
  syntax: { edition: number; label: string; features: string[] }
  /** Host built-ins the generated interpreter may read (a static baseline,
   * not a dynamic API detector). */
  builtins: string[]
  /** Module syntax and loader requirements the host must accept. */
  module: {
    format: ModuleFormat
    /** Native (external) import specifiers, in first-encounter order. */
    externalSpecifiers: string[]
    /** Literal `import()` requests left for the host loader. */
    dynamicImports: string[]
    importMeta: boolean
    topLevelAwait: boolean
    /** Attribute sets restated for the loader, for example `type=json`. */
    importAttributes: string[]
  }
}

/** Capabilities observed in emitted bytecode, including every nested function. */
export interface RuntimeRequirements {
  version: 1
  opcodes: OpcodeName[]
  binaryOperators: string[]
  unaryOperators: string[]
  intrinsics: string[]
  functionKinds: Array<'sync' | 'async' | 'generator' | 'async-generator'>
  needsArguments: boolean
  needsDynamicImport: boolean
}

export interface AiNoticeOptions {
  /** Rights holder, rendered on one line (up to 160 UTF-16 code units). */
  publisher?: string
  /** Replace the default declaration body (up to 4096 UTF-16 code units). */
  text?: string
}

export type AiNoticeOption = boolean | AiNoticeOptions

export interface OutputOptions {
  /** Omit compiler-only metadata and initialized local slot names from the JS.
   * Incompatible with debug and sourcemap. The returned artifact stays intact. */
  stripMetadata?: boolean
  /** Prepend an optional publisher declaration to the final JS. */
  aiNotice?: AiNoticeOption
}

export interface CompileOptions extends OutputOptions {
  format?: ModuleFormat | 'auto'
  /** Assemble only required runtime capabilities by default. */
  runtime?: RuntimeMode
  /**
   * Deployment ECMAScript baseline (default `es2022`). Generated syntax must be
   * expressible at this edition; host built-ins and loader support are reported
   * in `environment` rather than assumed.
   */
  target?: EcmaTarget
  bundle?: boolean
  external?: string[]
  /**
   * Keep `external` ESM specifiers verbatim in native imports instead of
   * resolving them to absolute file URLs, so a host bundler can resolve,
   * deduplicate or keep them external. They are not resolved at compile time.
   */
  preserveExternals?: boolean
  basePath?: string
  debug?: boolean
  /**
   * Return a source map v3 in `map`. When an output file is written, the map is
   * written beside it as `<output>.map` and referenced by a sourceMappingURL.
   */
  sourcemap?: boolean
  obfuscate?: boolean
  obfuscateOptions?: Record<string, unknown>
}

export interface FunctionMeta {
  id: number
  name: string | null
  entry: number
  end: number
  registerCount: number
  slotCount: number
  params: number
  parameterSlots: number[]
  simpleParameters: boolean
  argumentsSlot?: number
  slotNames: string[]
  slotKinds: SlotKind[]
  async: boolean
  generator: boolean
  strict: boolean
  method: boolean
  /** Defer allocating the instance until a derived class reaches super(). */
  derivedConstructor?: boolean
  module: boolean
  length: number
  parameterEnd?: number
}

export interface ProgramArtifact {
  format: ModuleFormat
  bytecode: number[]
  constantPool: any[]
  functions: FunctionMeta[]
  entryFunctionId: number
  exportNames: string[]
  /** Informational manifest; packing recomputes it from validated bytecode. */
  runtimeRequirements?: RuntimeRequirements
  /** Generated, collision-free name for the ESM binding notification hook. */
  notifyIdentifier?: string
  /** Native namespace imports for host external dependencies in ESM output. */
  hostImports?: Array<{ source: string; names: string[]; attributes?: ImportAttributes }>
  /** Entry exports delegated directly to native host bindings. */
  hostExports?: Array<{ exported: string; source: string; imported: string; namespace?: boolean; attributes?: ImportAttributes }>
  /** Specifiers whose `export * from` is linked natively by the host. */
  hostStarExports?: Array<{ source: string; attributes?: ImportAttributes }>
  /**
   * Module instance protocol (compileModule): the VM returns `{ namespace,
   * evaluate }` and the ESM wrapper instantiates before evaluating, so native
   * cycles can call exported functions early. Listed exports get host bindings
   * initialized at instantiation like their native counterparts.
   */
  moduleInstance?: {
    functionExports: string[]
    varExports: string[]
    /** One group of export aliases for each lexical initialization, in evaluation order. */
    lexicalExports: string[][]
    /** Ordinary function declarations sharing a stable hoisted host identity. */
    linkedFunctions: string[][]
    /** Evaluation suspends at top-level await; the host settles the yields. */
    awaitable?: boolean
  }
  /** Import the interpreter from a shared runtime module instead of embedding it. */
  sharedRuntime?: { specifier: string }
  /**
   * compileModule facts restated as static host syntax: literal `import()`
   * specifiers, whether `import.meta` is read, and `import.meta.hot` markers.
   */
  hostModule?: { dynamicImports: string[]; importMeta: boolean; hotMarkers: string[] }
  debugInfo?: {
    instructions: string[]
  }
  /**
   * Compiler-side position table, not serialized into the program:
   * `[pc, line, column]` of each bytecode instruction start (one-based line,
   * zero-based column in the text given to compileProgram).
   */
  sourcePositions?: Array<[number, number, number]>
}

export interface BundleResult {
  code: string
  entryExports: string[]
}

export interface CompiledOutput {
  code: string
  artifact: ProgramArtifact
  /**
   * Syntax edition, host built-ins and module loader facts the deployment host
   * must provide. Not serialized into `code`.
   */
  environment: EnvironmentReport
  /**
   * File API only: absolute real paths of the files that produced `code` — the
   * entry, every inlined dependency, natively imported `file:` dependencies
   * whose classification was read, and the `package.json` files that decided
   * module format or package resolution. Build tools register these with their
   * watcher. Paths whose absence affected resolution are not included.
   */
  watchFiles?: string[]
  /**
   * Source map v3 (when `sourcemap: true`): each bytecode instruction start in
   * the serialized program maps to the original statement or expression.
   */
  map?: SourceMapV3
}

export interface SourceMapV3 {
  version: 3
  file?: string | null
  names: string[]
  sourceRoot?: string
  sources: (string | null)[]
  sourcesContent?: (string | null)[]
  mappings: string
  ignoreList?: number[]
}
