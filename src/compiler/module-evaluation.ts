import traverse from '@babel/traverse'
import * as t from '@babel/types'
import type { ModuleSourceBundle } from './bundler'
import type { ProgramArtifact } from './types'

/**
 * A native export cannot be put back in its temporal dead zone. Resume the
 * module generator only up to the next lexical initialization, then let the
 * host execute the corresponding top-level let. Do this after normalization:
 * a destructuring declaration can publish several bindings between getters.
 */
export function stageModuleEvaluation(
  file: t.File, linked: ModuleSourceBundle,
): NonNullable<ProgramArtifact['moduleInstance']> {
  const { localExports, functionExports, varExports, instanceIdentifier } = linked
  const lexicalExports: string[][] = []
  const linkedFunctions: string[][] = []
  const notify = t.identifier(linked.notifyIdentifier!)
  const links: t.Statement[] = []
  const checkpoints = (body: t.Statement[]): t.Statement[] => {
    const statements: t.Statement[] = []
    for (const statement of body) {
      if (t.isTryStatement(statement) && statement.block.extra?.vmTransparentScope) {
        statement.block.body = checkpoints(statement.block.body)
      }
      if (t.isFunctionDeclaration(statement) && statement.id && !statement.async && !statement.generator) {
        const names = localExports.get(statement.id.name)
        if (names) {
          const index = linkedFunctions.push(names) - 1
          links.push(t.expressionStatement(t.assignmentExpression('=', t.cloneNode(statement.id),
            t.callExpression(t.memberExpression(notify, t.identifier('link')), [t.numericLiteral(index), t.cloneNode(statement.id)]))))
        }
      }
      if (!t.isVariableDeclaration(statement) || statement.kind === 'var') {
        statements.push(statement)
        continue
      }
      for (const item of statement.declarations) {
        statements.push(t.inherits(t.variableDeclaration(statement.kind, [item]), statement))
        if (!t.isIdentifier(item.id)) continue
        const names = localExports.get(item.id.name)
        if (!names) continue
        lexicalExports.push(names)
        statements.push(t.expressionStatement(t.yieldExpression(t.cloneNode(item.id))))
      }
    }
    return statements
  }

  traverse(file, {
    VariableDeclarator(path) {
      if (!t.isIdentifier(path.node.id, { name: instanceIdentifier })) return
      const init = path.get('init')
      if (!init.isCallExpression()) throw new Error('Missing module instance call')
      const factory = init.get('callee')
      if (!factory.isFunctionExpression() || !factory.node.generator) throw new Error('Missing module generator')
      // var is already visible at instantiation. Publish subsequent initializers
      // immediately, including those in loops and normalized binding patterns.
      factory.traverse({
        Function(inner) { inner.skip() },
        VariableDeclarator(inner) {
          const { id, init } = inner.node
          if (!init || !t.isIdentifier(id) || !inner.parentPath.isVariableDeclaration({ kind: 'var' })) return
          if (!localExports.get(id.name)?.some(name => varExports.includes(name))) return
          inner.node.init = t.callExpression(notify, [t.assignmentExpression('=', t.cloneNode(id), init)])
        },
      })
      const body = checkpoints(factory.node.body.body)
      // Anonymous defaults have already been named by the linker at this point.
      const split = body.findIndex(s => t.isExpressionStatement(s) && t.isYieldExpression(s.expression))
      if (split < 0) throw new Error('Missing module instantiation boundary')
      body.splice(split, 0, ...links)
      factory.node.body.body = body
      path.stop()
    },
  })
  if (lexicalExports.flat().length + varExports.length + functionExports.length !== [...localExports.values()].flat().length) {
    throw new Error('Cannot preserve the initialization order of the module exports')
  }
  return { functionExports, varExports, lexicalExports, linkedFunctions, awaitable: linked.asyncModule }
}
