# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

script-vm-next is a register-based JavaScript virtualization compiler that transforms JS source code into compact bytecode executed by a pure-JS runtime interpreter. It produces self-contained JavaScript output (no native dependencies).

## Commands

```bash
pnpm build              # scripts/build.mjs: tsc -p tsconfig.build.json → dist/ plus the ESM wrapper
pnpm test               # Build, then run the full Vitest suite twice (runtime assembly auto and full)
pnpm test:unit          # Single Vitest run without building
pnpm test:watch         # Watch mode tests
npx vitest run src/__tests__/runtime.test.ts  # Run a single test file
npx vitest run -t "test name"                 # Run a single test by name
pnpm dev -- <input>     # Run CLI in dev mode via ts-node
```

Note: `pnpm test` chains `pnpm build && pnpm test:unit:runtimes`; `scripts/test-runtime-modes.mjs` reruns Vitest with `SCRIPT_VM_TEST_RUNTIME=auto` and `=full`. Other suites: `pnpm typecheck`, `pnpm lint`, `pnpm test:package`, `pnpm test:plugins` (packed tarball with Vite/Rollup/webpack/Rspack/esbuild), `pnpm test:e2e`, `pnpm test:test262`.

## Documentation

The documentation map is `docs/README.md`; register a new page there (`authority-id` for a primary page, `relations` for a supporting page) and give it `doc-kind` / `authority` front matter, in the same change that adds it. `docs/ontology-model.json` decomposes every mapped page into entities, attributes, relations and rules; add a receipt for a new page.

docs-map: docs/README.md

## Architecture

The compiler is a multi-stage pipeline. `src/compiler/pipeline.ts` resolves the output format and runs the bundler; `src/compiler/core-pipeline.ts` (`compileProgram`) runs parse → normalize → lower → allocate → emit → pack:

```
Source JS → [Bundle] → Parse (Babel) → Normalize AST → Lower to IR → Register Alloc → Emit Bytecode → Generate Runtime → Pack Artifact
```

### Pipeline Stages

1. **Bundler** (`bundler.ts`) — Optional. Resolves ESM/CJS imports, topologically sorts modules, detects circular dependencies. Runs before compilation when the source has module syntax.

2. **Frontend** (`frontend.ts`) — Parses source with Babel, normalizes AST (e.g., converts `ForStatement` init to preceding declarations), detects module format from file extension and syntax.

3. **Lowering** (`lowering.ts`) — The largest and most complex file. Converts AST into a flat register-based IR. Key abstractions:
   - `FunctionBuilder`: manages per-function state (slots, registers, labels, instruction stream)
   - `ScopeFrame`: tracks lexical scopes with runtime depth for closure environment resolution
   - Handles hoisting, TDZ checks, const write protection, and all JS control flow

4. **Register Allocation** (`regalloc.ts`) — Assigns virtual register indices to IR operands.

5. **Bytecode Emission** (`emit.ts`) — Converts IR instructions to numeric bytecode arrays, builds the constant pool, resolves jump labels to offsets.

6. **Runtime Generation** (`runtime-gen.ts`, called from `pack.ts`) — Auto-generates the JavaScript interpreter function (`__scriptvmRun`) that executes the bytecode. Includes environment/scope management, operator dispatch, closure creation, and async/generator support. In `auto` runtime mode, `runtime-requirements.ts` derives the opcodes and operators a program needs and `runtime-assembly.ts` prunes the interpreter to them (see `docs/runtime-assembly.md`).

7. **Packing** (`pack.ts`) — Combines runtime code + bytecode + metadata into final JS output, wrapped as IIFE/ESM/CJS.

### Key Data Structures

- **IR** (`ir.ts`): `IRInstruction` (40+ instruction types), `FunctionIR` (per-function IR with slots), `BindingRef` (slot or global reference), `SlotKind` (var/let/const/param/function/catch)
- **Opcodes** (`runtime/opcodes.ts`): 37 numeric opcodes (`OPCODES`) covering scopes, memory, properties, control flow, function calls, exceptions, async and generators, plus the `BINARY_OPS` / `UNARY_OPS` operator codes
- **Types** (`compiler/types.ts`): `CompileOptions`, `FunctionMeta`, `ProgramArtifact`, `CompiledOutput`

### Entry Points

- **API**: `src/index.ts` exports `compile()`, `transform()`, `resolveFormat()`
- **CLI**: `src/cli.ts` — `script-vm-next <input> [-o output] [-f format] [--no-bundle] [--external <modules>] [--debug] [--runtime auto|full]`

## Testing

Tests live in `src/__tests__/` and use Vitest. The suite is grouped by file name:

- `runtime.test.ts`, `core.test.ts`, `complex-e2e.test.ts` — core language features and end-to-end programs.
- `*-semantics.test.ts` — one file per semantic area (arguments, classes, completions, constants, expressions, function environments, intrinsics, iterators, modules, normalization, objects, parameters, private fields, strict property writes, templates, runtime).
- `modules.test.ts`, `module-compatibility.test.ts`, `static-package-modules.test.ts` — ESM/CJS bundling, re-exports and package resolution.
- `runtime-assembly.test.ts`, `runtime-requirements.test.ts` — interpreter pruning in `auto` runtime mode.
- `differential.test.ts` (helper `differential.ts`, `expectEquivalent()`) — compares VM output with native execution.
- `cli.test.ts` — end-to-end CLI compilation.

Test pattern: write JS source as a string → compile via `transform()` → execute output → assert `__result` global equals expected value. See `src/__tests__/helpers.ts` for the `compileAndRunSource`, `compileToEsmModule`, and `compileToCjsModule` utilities.

## Key Conventions

- Output format is auto-detected from file extension (`.mjs` → ESM, `.cjs` → CJS) and source syntax, but can be overridden with `--format`.
- Obfuscation is reserved and not implemented — calling `compile()` with `obfuscate: true` throws a `CompileError`.
- TypeScript is configured with `strict: false`, ES2020 target, CommonJS output.
- The runtime interpreter is generated as a string (not a static file) so it can be tree-shaken to only include opcodes actually used.
