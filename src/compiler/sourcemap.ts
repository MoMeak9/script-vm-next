import { GenMapping, addMapping, setSourceContent, toEncodedMap, type EncodedSourceMap } from '@jridgewell/gen-mapping'
import { TraceMap, eachMapping, originalPositionFor, type SourceMapInput } from '@jridgewell/trace-mapping'
import { serializeArtifact } from './artifact-serialization'
import type { ProgramArtifact, SourceMapV3 } from './types'

export type { EncodedSourceMap }

/** A generated module body and the map from it back to its original file. */
export interface MappedCode {
  code: string
  map?: SourceMapInput | null
}

/**
 * Concatenates generated text while composing each mapped piece into one map.
 * Mapped pieces must start at column 0 of a new line.
 */
export class MappedConcat {
  private readonly parts: string[] = []
  private readonly generator = new GenMapping()
  private line = 1
  private atLineStart = true

  add(text: string): void {
    this.append(text)
  }

  addMapped(piece: MappedCode): void {
    if (!this.atLineStart) this.append('\n')
    const startLine = this.line
    if (piece.map) {
      const trace = new TraceMap(piece.map)
      trace.sources.forEach((source, index) => {
        const content = trace.sourcesContent?.[index]
        if (source && content != null) setSourceContent(this.generator, source, content)
      })
      eachMapping(trace, (mapping) => {
        if (mapping.source == null || mapping.originalLine == null) return
        addMapping(this.generator, {
          generated: { line: mapping.generatedLine + startLine - 1, column: mapping.generatedColumn },
          source: mapping.source,
          original: { line: mapping.originalLine, column: mapping.originalColumn },
        })
      })
    }
    this.append(piece.code)
  }

  toString(): string {
    return this.parts.join('')
  }

  toMap(): EncodedSourceMap {
    return toEncodedMap(this.generator)
  }

  private append(text: string): void {
    if (!text) return
    this.parts.push(text)
    const lines = text.split('\n')
    this.line += lines.length - 1
    this.atLineStart = text.endsWith('\n')
  }
}

export interface ProgramMapOptions {
  /** Name of the generated file recorded in the map. */
  file?: string
  /** Source name for positions in the compiled text when there is no input map. */
  filename: string
  /** Compiled text, embedded as sourcesContent when there is no input map. */
  source: string
  /** Map from the compiled text (for example a bundle) back to original files. */
  inputMap?: SourceMapInput | null
}

/**
 * Source map v3 for a packed program. Each generated position is the start of
 * one bytecode instruction inside the serialized `bytecode` array; it maps to
 * the statement or expression the instruction was lowered from. The
 * interpreter itself and other wrapper code are unmapped.
 */
export function buildProgramSourceMap(code: string, artifact: ProgramArtifact, options: ProgramMapOptions): SourceMapV3 {
  const generator = new GenMapping({ file: options.file })
  const positions = artifact.sourcePositions ?? []
  const metadata = serializeArtifact(artifact)
  const metadataOffset = code.indexOf(metadata)
  const marker = '"bytecode":['
  const arrayOffset = metadata.indexOf(marker)
  if (metadataOffset < 0 || arrayOffset < 0 || code.indexOf(metadata, metadataOffset + 1) >= 0) {
    throw new Error('Cannot locate the serialized bytecode in the generated program')
  }
  // The metadata is single-line JSON, so every instruction is on its line.
  const before = code.slice(0, metadataOffset)
  const line = before.split('\n').length
  let column = metadataOffset - (before.lastIndexOf('\n') + 1) + arrayOffset + marker.length
  const columns: number[] = []
  for (const value of artifact.bytecode) {
    columns.push(column)
    column += JSON.stringify(value).length + 1
  }

  const input = options.inputMap ? new TraceMap(options.inputMap) : null
  if (input) {
    input.sources.forEach((source, index) => {
      const content = input.sourcesContent?.[index]
      if (source && content != null) setSourceContent(generator, source, content)
    })
  } else {
    setSourceContent(generator, options.filename, options.source)
  }
  for (const [pc, sourceLine, sourceColumn] of positions) {
    const original = input
      ? originalPositionFor(input, { line: sourceLine, column: sourceColumn })
      : { source: options.filename, line: sourceLine, column: sourceColumn }
    if (original.source == null || original.line == null || original.column == null) continue
    addMapping(generator, {
      generated: { line, column: columns[pc] },
      source: original.source,
      original: { line: original.line, column: original.column },
    })
  }
  return toEncodedMap(generator) as unknown as SourceMapV3
}
