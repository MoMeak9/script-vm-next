import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import traverse from '@babel/traverse'
import * as t from '@babel/types'
import { CompileError } from './diagnostics'
import { resolutionManifests, resolveImportUrls } from './module-resolution'

function relativeUrl(relative: string) {
  const encoded = relative.split(path.sep).map(encodeURIComponent).join('/')
  return encoded.startsWith('../') ? encoded : './' + encoded
}

/** The loader resolves imports against the emitted file. Keep specifiers
 * relative so moving a complete output tree does not pin the source machine. */
export function rebaseDynamicImports(
  ast: t.File, importer: string, outputDir: string, marker: string, literals: Set<string>,
  inputs: Set<string>, preserve?: Set<string>,
) {
  const relative = path.relative(outputDir, path.dirname(importer))
  const base = relative ? relativeUrl(relative) + '/' : ''
  const packages = new Map<string, t.CallExpression[]>()
  const unsupported = (node: t.CallExpression, reason: string) => {
    throw new CompileError(reason + ' Use compileModule to retain the original host resolution context.', {
      code: 'UNSUPPORTED_MODULE', stage: 'bundle', filename: importer, line: node.loc?.start.line,
      column: node.loc ? node.loc.start.column + 1 : undefined,
    })
  }
  traverse(ast, {
    CallExpression(p) {
      if (!t.isImport(p.node.callee)) return
      const arg = p.node.arguments[0]
      const literal = t.isStringLiteral(arg) ? arg.value
        : t.isTemplateLiteral(arg) && !arg.expressions.length ? arg.quasis[0].value.cooked : undefined
      if (base && path.isAbsolute(relative)) unsupported(p.node, 'Cannot rebase import() across filesystem roots.')
      if (literal != null) {
        if (!base || /^(?:\/|[a-z][a-z\d+.-]*:)/i.test(literal) || preserve?.has(literal)) {
          literals.add(literal)
        } else if (/^\.{1,2}(?:\/|$)/.test(literal)) {
          const rebased = base + literal.replace(/^\.\//, '')
          p.node.arguments[0] = t.inherits(t.stringLiteral(rebased), arg)
          literals.add(rebased)
        } else {
          if (!packages.has(literal)) packages.set(literal, [])
          packages.get(literal)!.push(p.node)
        }
      } else if (base && t.isExpression(arg)) {
        // The marker is collision-free across the whole bundle and replaced
        // with a private intrinsic after the bundle has been parsed.
        p.node.arguments[0] = t.callExpression(t.identifier(marker), [arg, t.stringLiteral(base)])
      }
    },
  })

  // Bare requests from different directories can refer to different copies
  // of a package. Resolve their URLs in the original package scope, without
  // loading them or converting a lazy dependency into a static import.
  const names = [...packages.keys()]
  const resolutions = resolveImportUrls(names, importer)
  names.forEach((name, index) => {
    const calls = packages.get(name)!
    const { url, error } = resolutions[index]
    if (!url) unsupported(calls[0], `Cannot preserve import('${name}') from '${importer}': ${error}`)
    let specifier = url!
    if (specifier.startsWith('file:')) {
      const target = new URL(specifier)
      const filename = fileURLToPath(target)
      for (const manifest of resolutionManifests(filename)) inputs.add(manifest)
      specifier = relativeUrl(path.relative(outputDir, filename)) + target.search + target.hash
    }
    for (const call of calls) call.arguments[0] = t.inherits(t.stringLiteral(specifier), call.arguments[0])
    literals.add(specifier)
  })
}
