import * as parser from '@babel/parser'
import traverseModule from '@babel/traverse'
import type { NodePath } from '@babel/traverse'
import * as t from '@babel/types'
import { normalizeFunctionParameters } from './parameter-normalization'
import { inferFunctionNames } from './named-evaluation'
import { CompileError, compileStep } from './diagnostics'

// Babel publishes CommonJS. Native ESM and browser bundlers may expose its
// callable default one level below the module's default export.
const traverse: typeof traverseModule = typeof traverseModule === 'function'
  ? traverseModule
  : (traverseModule as unknown as { default: typeof traverseModule }).default

const PARSER_PLUGINS: parser.ParserPlugin[] = [
  'classProperties',
  'classPrivateProperties',
  'classPrivateMethods',
  'classStaticBlock',
  'optionalChaining',
  'nullishCoalescingOperator',
  'bigInt',
  'dynamicImport',
]

export function parseSource(source: string, sourceType: 'module' | 'script' | 'unambiguous'): t.File {
  const file = parser.parse(source, {
    sourceType,
    plugins: PARSER_PLUGINS,
  })
  validateRegExpLiterals(file)
  return file
}

/** A direct eval would run host-evaluated code that cannot see VM bindings,
 * so it is rejected instead of compiled. An unshadowed `eval(...)` or `(eval)(...)`
 * call is direct; `(0, eval)(...)`, `eval?.(...)` and member calls are indirect. */
function findDirectEval(file: t.File): t.CallExpression | undefined {
  let found: t.CallExpression | undefined
  traverse(file, {
    CallExpression(path) {
      if (t.isIdentifier(path.node.callee, { name: 'eval' }) && !path.scope.getBinding('eval')) {
        found = path.node
        path.stop()
      }
    },
  })
  return found
}

export function rejectDirectEval(file: t.File, filename?: string): void {
  const call = compileStep('validate', filename, () => findDirectEval(file))
  if (!call) return
  throw new CompileError(
    'Direct eval is not supported: evaluated code cannot access the VM\'s bindings. Use indirect eval ((0, eval)(code)) for global code.',
    {
      code: 'UNSUPPORTED_FEATURE', stage: 'validate', filename,
      line: call.loc?.start.line,
      column: typeof call.loc?.start.column === 'number' ? call.loc.start.column + 1 : undefined,
    }
  )
}

// Babel does not check regular expression patterns. Pattern and flag errors
// are early errors, so report them as parse-stage SyntaxErrors.
function validateRegExpLiterals(file: t.File) {
  traverse(file, {
    RegExpLiteral(path) {
      const { pattern, flags, loc } = path.node
      try {
        new RegExp(pattern, flags)
      } catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause
        throw Object.assign(cause, { loc: loc?.start })
      }
    },
  })
}

function classLocal(name: string): t.Identifier {
  return t.identifier(`@script-vm/class/${name}`)
}

function strictClassBody(statements: t.Statement[]): t.BlockStatement {
  return t.blockStatement(statements, [t.directive(t.directiveLiteral('use strict'))])
}

function classHelper(source: string, names: string[]): t.Statement[] {
  const ast = parseSource(source, 'script')
  traverse(ast, {
    Identifier(path) {
      if (names.includes(path.node.name)) path.node.name = classLocal(path.node.name).name
      else if (['Object', 'Reflect', 'ReferenceError', 'TypeError', 'PropertyKey', 'FunctionName'].includes(path.node.name)) {
        path.node.name = classIntrinsic(path.node.name as 'Object').name
      }
    },
  })
  return ast.program.body as t.Statement[]
}

function transformSuperCalls(
  bodyStatements: t.Statement[],
  classId: t.Identifier,
  isStatic = false,
  derivedConstructor = false
) {
  const ast = t.file(
    t.program([
      t.functionDeclaration(t.identifier('_tmp'), [], t.blockStatement(bodyStatements)),
    ])
  )

  const root = ast.program.body[0]
  const receiver = () => derivedConstructor
    ? t.callExpression(classLocal('getThis'), [])
    : t.thisExpression()
  const home = () => isStatic ? t.cloneNode(classId) : t.memberExpression(t.cloneNode(classId), t.identifier('prototype'))
  const superRef = (member: t.MemberExpression) => t.memberExpression(
    t.callExpression(classLocal('superRef'), [
      home(), receiver(), member.computed ? member.property as t.Expression
        : t.stringLiteral((member.property as t.Identifier).name),
    ]),
    t.identifier('value')
  )

  traverse(ast, {
    Function(path) {
      if (path.node !== root && !path.isArrowFunctionExpression()) path.skip()
    },
    Class(path) {
      // Heritage and computed keys belong to the enclosing lexical context;
      // method bodies and field initializers belong to the nested class.
      const expressions: { get(): t.Expression; set(value: t.Expression): void }[] = []
      if (path.node.superClass) expressions.push({
        get: () => path.node.superClass as t.Expression,
        set: value => { path.node.superClass = value },
      })
      for (const member of path.node.body.body) {
        if ('computed' in member && member.computed && 'key' in member) expressions.push({
          get: () => member.key as t.Expression,
          set: value => { member.key = value },
        })
      }
      for (const expression of expressions) {
        const statement = t.expressionStatement(expression.get())
        const statements = [statement]
        transformSuperCalls(statements, classId, isStatic, derivedConstructor)
        expression.set((statements[0] as t.ExpressionStatement).expression)
      }
      path.skip()
    },
    UnaryExpression(path) {
      const argument = path.node.argument
      if (path.node.operator !== 'delete' || !t.isMemberExpression(argument) || !t.isSuper(argument.object)) return
      // Evaluate the receiver and key expression, but never coerce the key of
      // a super reference rejected by delete.
      path.replaceWith(t.sequenceExpression([
        receiver(),
        ...(argument.computed ? [argument.property as t.Expression] : []),
        t.callExpression(classLocal('deleteSuper'), []),
      ]))
      path.skip()
    },
    CallExpression: { exit(path) {
      const callee = path.node.callee
      if (t.isSuper(callee)) {
        path.replaceWith(
          t.callExpression(classLocal('initThis'), [t.callExpression(
            t.memberExpression(classIntrinsic('Reflect'), t.identifier('construct')),
            [t.callExpression(t.memberExpression(classIntrinsic('Object'), t.identifier('getPrototypeOf')), [t.cloneNode(classId)]),
              buildConcatArgs(path.node.arguments as (t.Expression | t.SpreadElement)[]),
              t.metaProperty(t.identifier('new'), t.identifier('target'))]
          )])
        )
        path.skip()
        return
      }

      if (t.isMemberExpression(callee) && t.isSuper(callee.object)) {
        path.replaceWith(
          t.callExpression(
            t.memberExpression(classIntrinsic('Reflect'), t.identifier('apply')),
            [superRef(callee), receiver(), buildConcatArgs(path.node.arguments as (t.Expression | t.SpreadElement)[])]
          )
        )
        path.skip()
      }
    } },
    MemberExpression: { exit(path) {
      if (t.isSuper(path.node.object) && !path.parentPath.isCallExpression({ callee: path.node })) {
        path.replaceWith(superRef(path.node))
        path.skip()
      }
    } },
    ThisExpression(path) {
      if (!derivedConstructor) return
      path.replaceWith(receiver())
      path.skip()
    },
    ReturnStatement: { exit(path) {
      if (!derivedConstructor || path.getFunctionParent()?.node !== root) return
      // Validate the final completion only after finally clauses have run.
      path.replaceWith(t.blockStatement([
        t.expressionStatement(t.assignmentExpression('=', classLocal('returnValue'), path.node.argument ?? t.unaryExpression('void', t.numericLiteral(0)))),
        t.breakStatement(classLocal('return')),
      ]))
      path.skip()
    } },
  })

  const transformed = [...(ast.program.body[0] as t.FunctionDeclaration).body.body]
  bodyStatements.length = 0
  bodyStatements.push(...transformed)
}

interface PrivateDescriptor {
  static: boolean
  kind: 'field' | 'method' | 'accessor'
  storageId: t.Identifier
  implementation?: t.FunctionExpression
  setter?: t.FunctionExpression
}

// Reserved names are injected after parsing and cannot be declared by source
// code. LOAD_GLOBAL resolves them to VM-private host intrinsics, so class
// helpers do not accidentally capture a user's Object/WeakMap/etc. binding.
function classIntrinsic(name: 'Object' | 'TypeError' | 'ReferenceError' | 'Reflect' | 'PropertyKey' | 'Proxy' | 'FunctionName'): t.Identifier {
  return t.identifier(`@script-vm/intrinsic/${name}`)
}

function privateOperation(descriptor: PrivateDescriptor, operation: 'read' | 'reference' | 'forCall' | 'has' | 'init', ...args: t.Expression[]) {
  return t.callExpression(t.memberExpression(t.cloneNode(descriptor.storageId), t.identifier(operation)), args)
}

function transformPrivateAst(ast: t.File, descriptors: Map<string, PrivateDescriptor>) {
  if (!descriptors.size) return
  // A nested class shadows only names declared in its own body. Its heritage
  // expression is outside that body's private environment.
  const descriptorFor = (path: NodePath, name: string) => {
    const descriptor = descriptors.get(name)
    if (descriptor && !path.findParent(parent => parent.isClassBody() && parent.node.body.some(member =>
      (t.isClassPrivateMethod(member) || t.isClassPrivateProperty(member)) && member.key.id.name === name
    ))) return descriptor
  }
  traverse(ast, {
    BinaryExpression: { exit(path) {
      const { operator, left, right } = path.node
      if (operator !== 'in' || !t.isPrivateName(left)) return
      const descriptor = descriptorFor(path, left.id.name)
      if (descriptor) path.replaceWith(atSource(privateOperation(descriptor, 'has', right), path.node))
    } },
    MemberExpression: { exit(path) {
      const { property, object } = path.node
      if (!t.isPrivateName(property)) return
      const descriptor = descriptorFor(path, property.id.name)
      if (!descriptor) return
      const parent = path.parentPath
      const writes = parent.isAssignmentExpression({ left: path.node }) || parent.isUpdateExpression({ argument: path.node })
        || parent.isForInStatement({ left: path.node }) || parent.isForOfStatement({ left: path.node })
      if (writes) {
        const reference = privateOperation(descriptor, 'reference', object as t.Expression)
        path.replaceWith(atSource(t.memberExpression(reference, t.identifier('value')), path.node))
      } else {
        const operation = parent.isCallExpression({ callee: path.node }) ? 'forCall' : 'read'
        path.replaceWith(atSource(privateOperation(descriptor, operation, object as t.Expression), path.node))
      }
      path.skip()
    } },
  })
}

function transformPrivateReferences(expression: t.Expression, descriptors: Map<string, PrivateDescriptor>) {
  const ast = t.file(t.program([t.expressionStatement(expression)]))
  transformPrivateAst(ast, descriptors)
  return (ast.program.body[0] as t.ExpressionStatement).expression
}

function transformPrivateBody(bodyStatements: t.Statement[], descriptors: Map<string, PrivateDescriptor>) {
  const fn = t.functionDeclaration(t.identifier('_tmp_private'), [], t.blockStatement(bodyStatements))
  transformPrivateAst(t.file(t.program([fn])), descriptors)
}

function buildClassEvaluation(node: t.ClassDeclaration | t.ClassExpression, classId: t.Identifier, namespace: string): t.Expression {
  const sourceClassId = classId
  classId = classLocal('constructor')
  const superClass = node.superClass
  const body = node.body.body
  const statements: t.Statement[] = []
  const superParam = superClass ? classLocal('super') : null
  const methodInitializers: t.Statement[] = []
  const staticMethodInitializers: t.Statement[] = []
  const privateDescriptors = new Map<string, PrivateDescriptor>()
  const helperStatements = classHelper(`
    function superRef(home, receiver, key) {
      var base = Object.getPrototypeOf(home);
      var converted = false;
      function referenceKey() {
        if (base === null) throw new TypeError('Cannot access a null super base');
        if (!converted) { key = PropertyKey(key); converted = true; }
        return key;
      }
      return Object.defineProperty({}, 'value', {
        get: function () { return Reflect.get(base, referenceKey(), receiver); },
        set: function (value) {
          if (!Reflect.set(base, referenceKey(), value, receiver)) throw new TypeError('Cannot assign to inherited property');
        }
      });
    }
    function deleteSuper() { throw new ReferenceError('Cannot delete a super property'); }
    function defineMethod(target, key, kind, fn) {
      key = PropertyKey(key);
      var name = FunctionName(key);
      Object.defineProperty(fn, 'name', { value: (kind === 'value' ? '' : kind + ' ') + name, configurable: true });
      var descriptor = { configurable: true, enumerable: false };
      descriptor[kind] = fn;
      if (kind === 'value') descriptor.writable = true;
      Object.defineProperty(target, key, descriptor);
    }
  `, ['superRef', 'deleteSuper', 'defineMethod'])

  // Collect declarations before rewriting any bodies, including both halves of
  // private accessors. All methods are installed before any field initializer.
  for (const member of body) {
    if (!t.isClassPrivateMethod(member) && !t.isClassPrivateProperty(member)) continue
    const name = member.key.id.name
    privateDescriptors.set(name, {
      kind: t.isClassPrivateProperty(member) ? 'field' : member.kind === 'method' ? 'method' : 'accessor',
      static: member.static,
      storageId: classLocal(`private-${name}`),
    })
  }

  for (const member of body) {
    if (!t.isClassPrivateMethod(member)) continue
    const name = member.key.id.name
    const descriptor = privateDescriptors.get(name)!
    const methodBody = t.cloneNode(member.body, true)
    transformSuperCalls(methodBody.body, classId, member.static)
    transformPrivateBody(methodBody.body, privateDescriptors)
    methodBody.directives = [t.directive(t.directiveLiteral('use strict'))]
    const impl = t.functionExpression(null, member.params as t.Identifier[], methodBody, member.generator, member.async)
    impl.extra = { ...member.extra, scriptVmMethod: true, vmFunctionName: '#' + name }
    if (member.kind === 'set') descriptor.setter = impl
    else descriptor.implementation = impl
  }

  for (const descriptor of privateDescriptors.values()) {
    const absent = () => t.unaryExpression('void', t.numericLiteral(0))
    const create = iteratorIntrinsic('CreatePrivateElement', [
      t.stringLiteral(descriptor.kind), descriptor.implementation ?? absent(), descriptor.setter ?? absent(),
    ])
    helperStatements.push(t.variableDeclaration('const', [t.variableDeclarator(descriptor.storageId, create)]))
    if (descriptor.kind !== 'field') {
      const initializers = descriptor.static ? staticMethodInitializers : methodInitializers
      initializers.push(t.expressionStatement(privateOperation(descriptor, 'init', t.thisExpression())))
    }
  }

  statements.push(...helperStatements)

  const constructorMethod = body.find((member) => t.isClassMethod(member) && member.kind === 'constructor') as t.ClassMethod | undefined

  let constructorParams: t.Identifier[] = []
  let constructorBody: t.Statement[] = []

  if (constructorMethod) {
    constructorParams = constructorMethod.params.map((param) => {
      if (!t.isIdentifier(param)) {
        throw new Error('Constructor params should be desugared before class lowering')
      }
      return param
    })
    constructorBody = [...constructorMethod.body.body]
    transformPrivateBody(constructorBody, privateDescriptors)
  } else if (superClass) {
    constructorBody = [
      t.expressionStatement(
        t.callExpression(classLocal('initThis'), [t.callExpression(
          t.memberExpression(classIntrinsic('Reflect'), t.identifier('construct')),
          [t.callExpression(t.memberExpression(classIntrinsic('Object'), t.identifier('getPrototypeOf')), [t.cloneNode(classId)]),
            t.identifier('arguments'), t.metaProperty(t.identifier('new'), t.identifier('target'))]
        )])
      ),
    ]
  }

  const orderedInstanceInitializers = [...methodInitializers]
  const orderedStaticAssignments = [...staticMethodInitializers]
  const fieldKeys = new Map<t.ClassProperty, t.VariableDeclaration>()

  for (const member of body) {
    if (t.isStaticBlock(member)) {
      const block = member.body.map(statement => t.cloneNode(statement, true))
      transformPrivateBody(block, privateDescriptors)
      transformSuperCalls(block, classId, true)
      // Each block has a separate var scope and the class as its receiver.
      orderedStaticAssignments.push(t.expressionStatement(iteratorIntrinsic('Apply', [
        t.functionExpression(null, [], strictClassBody(block)), t.cloneNode(classId), t.arrayExpression([]),
      ])))
      continue
    }
    if (!t.isClassProperty(member) && !t.isClassPrivateProperty(member)) continue

    const initializers = member.static ? orderedStaticAssignments : orderedInstanceInitializers
    const temporaries = member.extra?.vmFieldTemporaries as t.Statement[] | undefined
    if (temporaries) initializers.push(...temporaries)
    const value = member.value
      ? transformPrivateReferences(t.cloneNode(member.value, true), privateDescriptors)
      : t.unaryExpression('void', t.numericLiteral(0))
    const anonymous = t.isArrowFunctionExpression(value) || t.isFunctionExpression(value) && !value.id
    if (t.isClassPrivateProperty(member)) {
      const name = member.key.id.name
      if (anonymous || t.isClassExpression(value) && !value.id) value.extra = { ...value.extra, vmFunctionName: '#' + name }
      const init = privateOperation(privateDescriptors.get(name)!, 'init', t.thisExpression(), value)
      initializers.push(t.expressionStatement(atSource(init, member)))
      continue
    }

    let key: t.Expression
    if (member.computed) {
      // Compute and coerce the key once during class definition, interleaved
      // with method keys. Only the value expression runs per instance.
      key = classLocal(`field-key-${fieldKeys.size}`)
      const expression = transformPrivateReferences(member.key as t.Expression, privateDescriptors)
      fieldKeys.set(member, t.variableDeclaration('const', [
        t.variableDeclarator(key, iteratorIntrinsic('PropertyKey', [expression])),
      ]))
    } else {
      key = t.isIdentifier(member.key) ? t.stringLiteral(member.key.name)
        : t.isNumericLiteral(member.key) ? t.stringLiteral(String(member.key.value)) : member.key as t.Expression
    }
    if (t.isClassExpression(value) && !value.id) value.extra = { ...value.extra, vmClassNameExpression: key }
    const define = iteratorIntrinsic('ObjectDefineData', [
      t.thisExpression(), t.cloneNode(key), value, t.booleanLiteral(anonymous),
    ])
    initializers.push(t.expressionStatement(atSource(define, member)))
  }

  // Field expressions close over the class environment, never over constructor
  // parameters, its local variables or its new.target. Derived classes call
  // this initializer with the object returned by super(), after binding this.
  const initializeInstance: t.Statement[] = []
  if (orderedInstanceInitializers.length) {
    transformSuperCalls(orderedInstanceInitializers, classId)
    const initialize = classLocal('initializeInstance')
    statements.push(t.functionDeclaration(initialize, [], strictClassBody(orderedInstanceInitializers)))
    initializeInstance.push(t.expressionStatement(iteratorIntrinsic('Apply', [
      t.cloneNode(initialize), superClass ? classLocal('thisValue') : t.thisExpression(), t.arrayExpression([]),
    ])))
  }

  if (superClass) {
    transformSuperCalls(constructorBody, classId, false, true)
    const helpers = classHelper(`
      var thisValue, returnValue;
      function getThis() {
        if (thisValue === void 0) throw new ReferenceError('Must call super constructor before accessing this');
        return thisValue;
      }
      function initThis(value) {
        if (thisValue !== void 0) throw new ReferenceError('Super constructor may only be called once');
        thisValue = value;
        return thisValue;
      }
      function finish(value) {
        if (value !== void 0) {
          if (value !== null && (typeof value === 'object' || typeof value === 'function')) return value;
          throw new TypeError('Derived constructors may only return object or undefined');
        }
        return getThis();
      }
    `, ['thisValue', 'returnValue', 'getThis', 'initThis', 'finish'])
    const initializer = helpers.find(statement => t.isFunctionDeclaration(statement) && statement.id?.name === classLocal('initThis').name) as t.FunctionDeclaration
    initializer.body.body.splice(2, 0, ...initializeInstance)
    const parameterEnd = constructorBody.findIndex(statement => statement.extra?.vmParameterPreludeEnd)
    const parameterPrelude = parameterEnd < 0 ? [] : constructorBody.splice(0, parameterEnd + 1)
    const returnBlock = t.blockStatement([
      ...constructorBody,
      // A finally break/continue can cancel a pending return. Falling through
      // the body clears its saved value; an actual return exits this label first.
      t.expressionStatement(t.assignmentExpression('=', classLocal('returnValue'), t.unaryExpression('void', t.numericLiteral(0)))),
    ])
    returnBlock.extra = { vmTransparentScope: true }
    constructorBody = [
      ...helpers,
      ...parameterPrelude,
      t.labeledStatement(classLocal('return'), returnBlock),
      t.returnStatement(t.callExpression(classLocal('finish'), [classLocal('returnValue')])),
    ]
  } else {
    transformSuperCalls(constructorBody, classId)
    constructorBody.unshift(...initializeInstance)
  }
  constructorBody.unshift(t.ifStatement(
    t.unaryExpression('!', t.metaProperty(t.identifier('new'), t.identifier('target'))),
    t.throwStatement(t.newExpression(classIntrinsic('TypeError'), [t.stringLiteral('Class constructor cannot be invoked without new')]))
  ))
  const constructor = t.functionDeclaration(t.identifier(classId.name), constructorParams, strictClassBody(constructorBody))
  constructor.extra = {
    ...node.extra, ...constructorMethod?.extra,
    vmFunctionName: node.extra?.vmFunctionName ?? node.id?.name ?? '',
    vmDerivedConstructor: Boolean(superClass),
  }
  statements.push(constructor)

  if (node.extra?.vmClassNameExpression) {
    const key = node.extra.vmClassNameExpression as t.Expression
    const name = t.callExpression(classIntrinsic('FunctionName'), [t.cloneNode(key)])
    statements.push(t.expressionStatement(t.callExpression(
      t.memberExpression(classIntrinsic('Object'), t.identifier('defineProperty')),
      [classId, t.stringLiteral('name'), t.objectExpression([
        t.objectProperty(t.identifier('value'), name),
        t.objectProperty(t.identifier('configurable'), t.booleanLiteral(true)),
      ])]
    )))
  }

  if (superClass) {
    // A proxy preserves IsConstructor while its construct trap avoids executing
    // the superclass or reading its prototype during this validation step.
    statements.push(t.ifStatement(t.binaryExpression('!==', classLocal('super'), t.nullLiteral()), t.expressionStatement(
      t.callExpression(t.memberExpression(classIntrinsic('Reflect'), t.identifier('construct')), [
        t.newExpression(classIntrinsic('Proxy'), [classLocal('super'), t.objectExpression([
          t.objectProperty(t.identifier('construct'), t.functionExpression(null, [], t.blockStatement([t.returnStatement(t.objectExpression([]))]))),
        ])]), t.arrayExpression([]),
      ])
    )))
    statements.push(
      t.expressionStatement(
        t.assignmentExpression(
          '=',
          t.memberExpression(classId, t.identifier('prototype')),
          t.callExpression(
            t.memberExpression(classIntrinsic('Object'), t.identifier('create')),
            [t.conditionalExpression(
              t.binaryExpression('===', classLocal('super'), t.nullLiteral()), t.nullLiteral(),
              t.memberExpression(classLocal('super'), t.identifier('prototype'))
            )]
          )
        )
      )
    )
    statements.push(
      t.expressionStatement(
        t.callExpression(t.memberExpression(classIntrinsic('Object'), t.identifier('defineProperty')), [
          t.memberExpression(classId, t.identifier('prototype')), t.stringLiteral('constructor'),
          t.objectExpression([
            t.objectProperty(t.identifier('value'), classId),
            t.objectProperty(t.identifier('writable'), t.booleanLiteral(true)),
            t.objectProperty(t.identifier('configurable'), t.booleanLiteral(true)),
          ]),
        ])
      )
    )
    statements.push(t.ifStatement(t.binaryExpression('!==', classLocal('super'), t.nullLiteral()), t.expressionStatement(
      t.callExpression(t.memberExpression(classIntrinsic('Object'), t.identifier('setPrototypeOf')), [classId, classLocal('super')])
    )))
  }
  statements.push(t.expressionStatement(t.callExpression(
    t.memberExpression(classIntrinsic('Object'), t.identifier('defineProperty')), [classId, t.stringLiteral('prototype'),
      t.objectExpression([t.objectProperty(t.identifier('writable'), t.booleanLiteral(false))])]
  )))

  for (const member of body) {
    if (t.isClassProperty(member)) {
      const key = fieldKeys.get(member)
      if (key) statements.push(key)
      continue
    }

    if (!t.isClassMethod(member) || member.kind === 'constructor') {
      continue
    }

    const methodBody = t.cloneNode(member.body, true)
    transformSuperCalls(methodBody.body, classId, member.static)
    transformPrivateBody(methodBody.body, privateDescriptors)
    methodBody.directives = [t.directive(t.directiveLiteral('use strict'))]
    const fn = t.functionExpression(
      null,
      member.params as t.Identifier[],
      methodBody,
      member.generator,
      member.async
    )
    fn.extra = { ...member.extra, scriptVmMethod: true }
    const key = member.computed ? transformPrivateReferences(member.key as t.Expression, privateDescriptors)
      : t.isIdentifier(member.key) ? t.stringLiteral(member.key.name) : member.key as t.Expression

    statements.push(t.expressionStatement(t.callExpression(classLocal('defineMethod'), [
      member.static ? classId : t.memberExpression(classId, t.identifier('prototype')), key,
      t.stringLiteral(member.kind === 'get' || member.kind === 'set' ? member.kind : 'value'), fn,
    ])))
  }

  // The class name is an immutable inner binding. Keep it uninitialized while
  // computed method keys run, and never use it for generated helper references.
  if (node.id) statements.push(t.variableDeclaration('const', [t.variableDeclarator(sourceClassId, classId)]))

  if (orderedStaticAssignments.length > 0) {
    transformSuperCalls(orderedStaticAssignments, classId, true)
    // Static field initializers evaluate with the class as their `this` value.
    statements.push(t.expressionStatement(iteratorIntrinsic('Apply', [
      t.functionExpression(null, [], strictClassBody(orderedStaticAssignments)), t.cloneNode(classId), t.arrayExpression([]),
    ])))
  }

  statements.push(t.expressionStatement(classId))

  // A class definition creates a lexical environment, not a function call.
  // Keep keys/heritage in the caller's frame (including yield, arguments and
  // new.target), while every evaluation gets its own helper/name bindings.
  const declarations: t.Statement[] = []
  const evaluation: t.Statement[] = []
  if (superParam) evaluation.push(t.variableDeclaration('let', [t.variableDeclarator(superParam, superClass)]))
  for (const statement of statements) {
    if (t.isFunctionDeclaration(statement)) {
      const fn = t.functionExpression(null, statement.params, statement.body, statement.generator, statement.async)
      fn.extra = statement.extra
      declarations.push(t.variableDeclaration('const', [t.variableDeclarator(statement.id!, fn)]))
    } else {
      if (t.isVariableDeclaration(statement) && statement.kind === 'var') statement.kind = 'let'
      evaluation.push(statement)
    }
  }
  const block = t.blockStatement([...declarations, ...evaluation])
  block.extra = { vmClassEvaluation: true }
  const expression = t.doExpression(block)
  const ast = t.file(t.program([t.expressionStatement(expression)]))
  traverse(ast, {
    Identifier(path) {
      // Already namespaced references belong to an outer class. In particular,
      // lexical super in a nested class key must retain that outer home object.
      if (/^@script-vm\/class\/(?!scope-)/.test(path.node.name)) {
        path.node.name = path.node.name.replace('@script-vm/class/', `@script-vm/class/scope-${namespace}/`)
      }
    },
  })
  return expression
}

function iteratorIntrinsic(name: string, args: t.Expression[]): t.CallExpression {
  return t.callExpression(t.identifier(`@script-vm/intrinsic/${name}`), args)
}

function transparentBlock(statements: t.Statement[]): t.BlockStatement {
  const block = t.blockStatement(statements)
  // Iterator cleanup must not introduce a new lexical scope for declarations.
  block.extra = { ...block.extra, vmTransparentScope: true }
  return block
}

function desugarPattern(
  pattern: t.ObjectPattern | t.ArrayPattern,
  source: t.Expression,
  kind: 'var' | 'let' | 'const',
  statements: t.Statement[],
  nextId: () => string
) {
  desugarPatternImpl(pattern, source, kind, statements, nextId)
}

function desugarAssignmentPattern(
  pattern: t.ObjectPattern | t.ArrayPattern,
  source: t.Expression,
  statements: t.Statement[],
  nextId: () => string
) {
  desugarPatternImpl(pattern, source, null, statements, nextId)
}

function desugarPatternImpl(
  pattern: t.ObjectPattern | t.ArrayPattern,
  source: t.Expression,
  kind: 'var' | 'let' | 'const' | null,
  statements: t.Statement[],
  nextId: () => string
) {
  const temporary = (value: t.Expression, output = statements): t.Identifier => {
    const id = t.identifier(nextId())
    output.push(t.variableDeclaration('var', [t.variableDeclarator(id, value)]))
    return id
  }
  const bind = (target: t.Node, value: t.Expression, output: t.Statement[]) => {
    let destination = t.isAssignmentPattern(target) ? target.left : target
    // Assignment references are evaluated before IteratorStep/GetV/defaults.
    if (!kind && t.isMemberExpression(destination)) {
      const object = temporary(destination.object as t.Expression, output)
      const key = destination.computed
        ? temporary(destination.property as t.Expression, output)
        : destination.property
      destination = t.memberExpression(object, key as t.Expression, destination.computed)
    }
    if (t.isAssignmentPattern(target)) {
      const current = temporary(value, output)
      value = t.conditionalExpression(
        t.binaryExpression('===', current, t.unaryExpression('void', t.numericLiteral(0))),
        target.right,
        current
      )
    }
    if (t.isObjectPattern(destination) || t.isArrayPattern(destination)) {
      desugarPatternImpl(destination, temporary(value, output), kind, output, nextId)
    } else if (kind && t.isIdentifier(destination)) {
      output.push(t.variableDeclaration(kind, [t.variableDeclarator(destination, value)]))
    } else {
      output.push(t.expressionStatement(t.assignmentExpression('=', destination as t.LVal, value)))
    }
  }

  if (t.isObjectPattern(pattern)) {
    statements.push(t.expressionStatement(iteratorIntrinsic('RequireObject', [source])))
    const excludes: t.Expression[] = []
    for (const property of pattern.properties) {
      if (t.isRestElement(property)) {
        bind(property.argument, iteratorIntrinsic('ObjectRest', [source, t.arrayExpression(excludes)]), statements)
        continue
      }
      let key: t.Expression
      if (property.computed) {
        key = temporary(iteratorIntrinsic('PropertyKey', [property.key as t.Expression]))
      } else if (t.isIdentifier(property.key)) {
        key = t.stringLiteral(property.key.name)
      } else {
        key = t.stringLiteral(String((property.key as t.StringLiteral | t.NumericLiteral).value))
      }
      excludes.push(key)
      bind(property.value, t.memberExpression(source, key, true), statements)
    }
    return
  }

  const iterator = temporary(iteratorIntrinsic('IteratorStart', [source]))
  const body: t.Statement[] = []
  for (const element of pattern.elements) {
    if (!element) {
      body.push(t.expressionStatement(iteratorIntrinsic('IteratorStep', [iterator, t.booleanLiteral(true)])))
    } else if (t.isRestElement(element)) {
      bind(element.argument, iteratorIntrinsic('IteratorRest', [iterator]), body)
    } else {
      bind(element, iteratorIntrinsic('IteratorStep', [iterator]), body)
    }
  }
  const error = t.identifier(nextId())
  statements.push(t.tryStatement(
    transparentBlock(body),
    t.catchClause(error, t.blockStatement([
      t.expressionStatement(iteratorIntrinsic('IteratorClose', [iterator, t.booleanLiteral(true)])),
      t.throwStatement(error),
    ])),
    t.blockStatement([t.expressionStatement(iteratorIntrinsic('IteratorClose', [iterator]))])
  ))
}


function buildConcatArgs(elements: (t.Expression | t.SpreadElement)[]): t.Expression {
  const groups: t.Expression[] = []
  let current: t.Expression[] = []
  for (const element of elements) {
    if (t.isSpreadElement(element)) {
      if (current.length) {
        groups.push(t.arrayExpression(current))
        current = []
      }
      groups.push(iteratorIntrinsic('IteratorRest', [iteratorIntrinsic('IteratorStart', [element.argument])]))
    } else {
      current.push(element)
    }
  }
  if (current.length) groups.push(t.arrayExpression(current))
  if (!groups.length) return t.arrayExpression([])
  if (groups.length === 1) return groups[0]
  return iteratorIntrinsic('FlattenArrays', [t.arrayExpression(groups)])
}

function getEnclosingBody(path: NodePath): t.Statement[] {
  for (let child = path; child.parentPath; child = child.parentPath) {
    const parent = child.parentPath
    if (parent.isProgram()) return parent.node.body as t.Statement[]
    if (parent.isStaticBlock()) return parent.node.body
    // The initializer frame is created later by buildClassEvaluation. Keep its
    // temporaries with the field, including when a nested class gets cloned.
    // Computed keys still run in the enclosing frame at class definition time.
    if ((parent.isClassProperty() || parent.isClassPrivateProperty()) && child.key === 'value') {
      const extra = parent.node.extra ??= {}
      return (extra.vmFieldTemporaries ??= []) as t.Statement[]
    }
    if (!parent.isFunction()) continue
    // A method's computed key is evaluated outside its own function body.
    if ((parent.isClassMethod() || parent.isObjectMethod()) && parent.node.computed && child.key === 'key') continue
    if (t.isBlockStatement(parent.node.body)) return parent.node.body.body
    break
  }
  throw new Error('Unable to declare temporary binding for normalized expression')
}

function declareTempBindings(path: any, ids: t.Identifier[]) {
  if (ids.length === 0) return
  getEnclosingBody(path).unshift(
    t.variableDeclaration('var', ids.map((id) => t.variableDeclarator(t.cloneNode(id, true))))
  )
}

function toPropertyKeyExpression(key: t.Expression | t.Identifier, computed: boolean): t.Expression {
  if (computed) {
    return t.cloneNode(key as t.Expression, true)
  }
  if (t.isIdentifier(key)) {
    return t.stringLiteral(key.name)
  }
  return t.cloneNode(key as t.Expression, true)
}

function transformObjectSuper(body: t.BlockStatement, home: t.Identifier, strict: boolean) {
  const root = t.functionDeclaration(t.identifier('_method'), [], body)
  const ast = t.file(t.program([root]))
  const reference = (member: t.MemberExpression) => t.memberExpression(
    iteratorIntrinsic('ObjectSuperReference', [
      t.cloneNode(home),
      toPropertyKeyExpression(member.property as t.Expression, member.computed),
      t.thisExpression(), t.booleanLiteral(strict),
    ]), t.identifier('value')
  )
  traverse(ast, {
    Function(path) {
      if (path.node !== root && !path.isArrowFunctionExpression()) path.skip()
    },
    Class(path) {
      // A nested class's heritage and computed keys retain the surrounding
      // method's super binding. Its method bodies establish different homes.
      const transformKey = (value: t.Expression): t.Expression => {
        const statement = t.expressionStatement(value)
        transformObjectSuper(t.blockStatement([statement]), home, true)
        return statement.expression
      }
      if (path.node.superClass) path.node.superClass = transformKey(path.node.superClass)
      for (const member of path.node.body.body) {
        if ('computed' in member && member.computed && 'key' in member) {
          member.key = transformKey(member.key as t.Expression)
        }
      }
      path.skip()
    },
    UnaryExpression(path) {
      const argument = path.node.argument
      if (path.node.operator !== 'delete' || !t.isMemberExpression(argument) || !t.isSuper(argument.object)) return
      // Delete evaluates a computed key expression, but does not coerce it or
      // look up the base before throwing the required ReferenceError.
      path.replaceWith(iteratorIntrinsic('ObjectSuperDelete', [
        toPropertyKeyExpression(argument.property as t.Expression, argument.computed),
      ]))
      path.skip()
    },
    CallExpression: { exit(path) {
      const callee = path.node.callee
      if (!t.isMemberExpression(callee) || !t.isSuper(callee.object)) return
      path.replaceWith(iteratorIntrinsic('Apply', [
        reference(callee), t.thisExpression(),
        buildConcatArgs(path.node.arguments as (t.Expression | t.SpreadElement)[]),
      ]))
      path.skip()
    } },
    MemberExpression: { exit(path) {
      if (!t.isSuper(path.node.object) || path.parentPath.isCallExpression({ callee: path.node })) return
      path.replaceWith(reference(path.node))
      path.skip()
    } },
  })
}

function buildObjectLiteralSequence(
  path: any,
  properties: (t.ObjectProperty | t.ObjectMethod | t.SpreadElement)[],
  nextId: () => string
): t.Expression {
  const target = t.identifier(nextId())
  const items: t.Expression[] = [
    t.assignmentExpression('=', t.cloneNode(target), t.objectExpression([])),
  ]

  for (const property of properties) {
    if (t.isSpreadElement(property)) {
      items.push(iteratorIntrinsic('ObjectSpread', [t.cloneNode(target), property.argument]))
      continue
    }

    const rawKey = toPropertyKeyExpression(property.key as t.Expression | t.Identifier, property.computed)
    // ToPropertyKey precedes evaluation of the value, including any side effects
    // from user coercion. Passing the raw object to defineProperty is too late.
    const key = property.computed ? iteratorIntrinsic('PropertyKey', [rawKey]) : rawKey
    if (t.isObjectProperty(property)) {
      if (!property.computed && !property.shorthand && t.isStringLiteral(rawKey, { value: '__proto__' })) {
        items.push(iteratorIntrinsic('ObjectSetPrototype', [t.cloneNode(target), property.value as t.Expression]))
      } else {
        const value = property.value as t.Expression
        const inferName = t.isArrowFunctionExpression(value) || t.isFunctionExpression(value) && !value.id
        items.push(iteratorIntrinsic('ObjectDefineData', [t.cloneNode(target), key, value, t.booleanLiteral(inferName)]))
      }
      continue
    }

    const home = t.identifier(nextId())
    const methodBody = t.cloneNode(property.body, true)
    const strict = path.isInStrictMode() || methodBody.directives.some(directive => directive.value.value === 'use strict')
    transformObjectSuper(methodBody, home, strict)
    const fn = t.functionExpression(null, property.params as any, methodBody, property.generator, property.async)
    fn.extra = { ...property.extra, scriptVmMethod: true }
    // Each method captures the actual object created on this evaluation, even
    // when a loop reuses the outer temporary or a method is later copied.
    const captureHome = t.callExpression(t.functionExpression(null, [home], t.blockStatement([
      t.returnStatement(fn),
    ])), [t.cloneNode(target)])
    items.push(iteratorIntrinsic('ObjectDefineMethod', [
      t.cloneNode(target), key, t.stringLiteral(property.kind === 'method' ? 'value' : property.kind), captureHome,
    ]))
  }

  items.push(t.cloneNode(target))
  declareTempBindings(path, [target])
  return t.sequenceExpression(items)
}

function atSource<T extends t.Node>(replacement: T, source: t.Node): T {
  replacement.loc = source.loc
  return replacement
}

type ChainNode = t.OptionalMemberExpression | t.OptionalCallExpression
type CallArgs = (t.Expression | t.SpreadElement)[]

function isChain(node: t.Node): node is ChainNode {
  return t.isOptionalMemberExpression(node) || t.isOptionalCallExpression(node)
}

function isChainContinuation(path: NodePath): boolean {
  const parent = path.parent
  // A plain MemberExpression ends short-circuiting, as in (x?.y).z.
  // A parenthesized call still needs the original Reference's receiver.
  return t.isOptionalMemberExpression(parent) && parent.object === path.node
    || (t.isOptionalCallExpression(parent) || t.isCallExpression(parent)) && parent.callee === path.node
    || t.isUnaryExpression(parent, { operator: 'delete' }) && parent.argument === path.node
}

function voidZero(): t.UnaryExpression {
  return t.unaryExpression('void', t.numericLiteral(0))
}

function isNullish(id: t.Identifier): t.LogicalExpression {
  return t.logicalExpression('||',
    t.binaryExpression('===', t.cloneNode(id), t.nullLiteral()),
    t.binaryExpression('===', t.cloneNode(id), voidZero()))
}

/** Capture the receiver while evaluating the callee itself, before the
 * computed key, getter or arguments. Never consult a user's .call or .apply. */
function callReference(callee: t.Expression, temp: () => t.Identifier) {
  if (t.isCallExpression(callee) && t.isIdentifier(callee.callee, { name: '@script-vm/intrinsic/WithCalleeOf' })) {
    const record = temp()
    return {
      fn: t.memberExpression(t.assignmentExpression('=', t.cloneNode(record), callee), t.identifier('callee')),
      receiver: t.memberExpression(record, t.identifier('receiver')),
    }
  }
  if (!t.isMemberExpression(callee)) return { fn: callee, receiver: voidZero() }
  if (t.isSuper(callee.object)) return { fn: callee, receiver: t.thisExpression() }
  const receiver = temp()
  const object = t.assignmentExpression('=', t.cloneNode(receiver), callee.object)
  return {
    fn: atSource(t.memberExpression(object, callee.property, callee.computed), callee),
    receiver,
  }
}

function applyCall(fn: t.Expression, receiver: t.Expression, args: CallArgs): t.CallExpression {
  return iteratorIntrinsic('Apply', [fn, receiver, buildConcatArgs(args)])
}

/** Process a continuous chain in one pass. Only Babel's Optional* nodes are
 * part of it. Other expressions (including grouped chains) are already
 * normalized by the child-first visitors. */
function desugarOptionalChain(
  path: NodePath,
  root: ChainNode,
  nextId: () => string,
  action: 'read' | 'delete' | 'call' = 'read',
): t.Expression {
  const temps: t.Identifier[] = []
  const temp = () => {
    const id = t.identifier(nextId())
    temps.push(id)
    return id
  }
  const segments: ChainNode[] = []
  let base: t.Expression = root
  while (isChain(base)) {
    segments.push(base)
    base = (t.isOptionalMemberExpression(base) ? base.object : base.callee) as t.Expression
  }

  let receiver: t.Expression = voidZero()
  const shortCircuit = () => action === 'delete' ? t.booleanLiteral(true) : voidZero()
  const build = (current: t.Expression): t.Expression => {
    const part = segments.pop()
    if (!part) {
      if (action === 'delete') return t.unaryExpression('delete', current)
      if (action === 'call') {
        const ref = callReference(current, temp)
        receiver = ref.receiver
        return ref.fn
      }
      return current
    }
    const guard = (expr: t.Expression, resume: (id: t.Identifier) => t.Expression) => {
      const id = temp()
      return atSource(t.sequenceExpression([
        t.assignmentExpression('=', t.cloneNode(id), expr),
        t.conditionalExpression(isNullish(id), shortCircuit(), resume(id)),
      ]), part)
    }
    if (t.isOptionalMemberExpression(part)) {
      const member = (object: t.Expression) => build(atSource(t.memberExpression(object, part.property, part.computed), part))
      return part.optional ? guard(current, member) : member(current)
    }
    const args = part.arguments as CallArgs
    if (!part.optional && !args.some(arg => t.isSpreadElement(arg))) {
      return build(atSource(t.callExpression(current, args), part))
    }
    const ref = callReference(current, temp)
    const invoke = (fn: t.Expression) => build(atSource(applyCall(fn, ref.receiver, args), part))
    return part.optional ? guard(ref.fn, invoke) : invoke(ref.fn)
  }

  let result = build(base)
  // (obj?.fn)(args) calls even on a short circuit, so evaluate args and
  // report a non-callable value in that case. obj?.fn(args) skips both.
  if (action === 'call') result = applyCall(result, receiver, (path.node as t.CallExpression).arguments as CallArgs)
  declareTempBindings(path, temps)
  return atSource(result, path.node)
}

// ForIn/OfHeadEvaluation runs the head expression in an environment that holds
// the loop's lexical names uninitialized. The declaration after the break is
// hoisted but never reached, so the names and any closure stay in TDZ.
function evaluateInHeadTdz(left: t.ForOfStatement['left'], right: t.Expression, nextId: () => string): { prelude: t.Statement[]; value: t.Expression } {
  if (!t.isVariableDeclaration(left) || left.kind === 'var') return { prelude: [], value: right }
  const names = Object.keys(t.getBindingIdentifiers(left.declarations[0].id))
  if (!names.length) return { prelude: [], value: right }
  const value = t.identifier(nextId())
  const label = t.identifier(nextId())
  return {
    prelude: [
      t.variableDeclaration('var', [t.variableDeclarator(value)]),
      t.labeledStatement(label, t.blockStatement([
        t.expressionStatement(t.assignmentExpression('=', t.cloneNode(value), right)),
        t.breakStatement(t.cloneNode(label)),
        t.variableDeclaration('let', names.map(name => t.variableDeclarator(t.identifier(name)))),
      ])),
    ],
    value: t.cloneNode(value),
  }
}

function isStrictCode(path: NodePath): boolean {
  for (let current: NodePath | null = path; current; current = current.parentPath) {
    const node = current.node
    if (t.isFunction(node) && t.isBlockStatement(node.body) && node.body.directives.some(directive => directive.value.value === 'use strict')) return true
    if (t.isClass(node)) return true
    if (t.isProgram(node)) return node.sourceType === 'module' || node.directives.some(directive => directive.value.value === 'use strict')
  }
  return false
}

/** The nearest non-arrow function owns `arguments`; arrows read it lexically.
 * Arrow normalization runs before `with` desugaring, so its function
 * expressions carry `scriptVmArrow` and must be traversed like arrows.
 * A computed method key evaluates in the enclosing scope, so the method that
 * carries it does not own an `arguments` reference inside the key. */
function nearestNonArrowFunction(path: NodePath): NodePath<t.Function> | null {
  let current: NodePath = path
  while (current.parentPath) {
    const parent = current.parentPath
    if (parent.isFunction()) {
      const arrow = parent.isArrowFunctionExpression() || parent.node.extra?.scriptVmArrow
      if (!arrow && current.key !== 'key') return parent as NodePath<t.Function>
    }
    current = parent
  }
  return null
}

/** Whether `arguments` at `path` resolves to a function declared inside the
 * `with` body. Only then is the with object unable to shadow it. */
function argumentsResolveInside(path: NodePath, body: NodePath): boolean {
  const owner = nearestNonArrowFunction(path)
  return Boolean(owner && owner.isDescendant(body))
}

/** Before other passes rewrite calls (spread arguments, optional calls), turn
 * each call whose identifier callee may resolve through an enclosing `with`
 * into an invocation of a callee record, so the with object can be supplied as
 * the receiver. `WithCalleeOf(f)` marks the reference; the `with` lowering
 * replaces it, and an unresolved marker evaluates to `f` with no receiver. */
function markWithCallees(file: t.File) {
  const insideInnermostWith = (path: NodePath, scope: any) => {
    const withPath = path.findParent(parent => parent.isWithStatement()) as NodePath<t.WithStatement> | null
    if (!withPath) return null
    const body = withPath.get('body')
    for (let current = scope; current; current = current.parent) if (current.path === body || current.path.isDescendant(body)) return true
    return false
  }
  const candidate = (path: NodePath, callee: t.Node): callee is t.Identifier => {
    if (!t.isIdentifier(callee) || callee.name.startsWith('@') || !callee.loc) return false
    const withPath = path.findParent(parent => parent.isWithStatement()) as NodePath<t.WithStatement> | null
    if (callee.name === 'arguments' && withPath && argumentsResolveInside(path, withPath.get('body'))) return false
    return insideInnermostWith(path, path.scope.getBinding(callee.name)?.scope) === false
  }
  const record = (callee: t.Identifier) => iteratorIntrinsic('WithCalleeOf', [callee])
  traverse(file, {
    CallExpression(path) {
      if (!path.findParent(parent => parent.isWithStatement()) || !candidate(path, path.node.callee)) return
      path.replaceWith(iteratorIntrinsic('WithInvoke', [record(path.node.callee as t.Identifier), ...(path.node.arguments as t.Expression[])]))
    },
    OptionalCallExpression(path) {
      const { node } = path
      if (!node.optional) return
      if (!path.findParent(parent => parent.isWithStatement()) || !candidate(path, node.callee)) return
      // The chain pass consumes the record at the call boundary, so even a
      // longer chain like f?.().x retains the with object's receiver.
      node.callee = record(node.callee)
    },
  })
}

/** Lower `with (object) body` to a block that binds ToObject(object) and routes
 * every identifier reference resolving outside the statement through Object
 * Environment Record helpers. Each helper receives a callback that performs the
 * static operation on the identifier alone, used when the object lacks the
 * binding; right-hand sides and arguments stay in place. Inner statements are
 * lowered first, so their fallbacks are rewritten again by enclosing ones. */
function desugarWithStatements(file: t.File, nextId: () => string, sourceName: (name: string) => string | undefined) {
  traverse(file, { Program(path) { path.scope.crawl() } })
  traverse(file, {
    WithStatement: { exit(path) {
      const object = t.identifier(nextId())
      // A statement body such as `with (o) var x = 1;` is traversed as a block
      // so its own declaration is rewritten along with nested ones.
      if (!t.isBlockStatement(path.node.body)) path.get('body').replaceWith(t.blockStatement([path.node.body]))
      const body = path.get('body')
      const insideBody = (scope: any) => {
        for (let current = scope; current; current = current.parent) if (current.path === body || current.path.isDescendant(body)) return true
        return false
      }
      // `var` initializers are assignments through the object environment.
      body.traverse({
        Function(inner) { inner.skip() },
        VariableDeclaration(declarationPath) {
          if (declarationPath.node.kind !== 'var' || !declarationPath.node.declarations.some(declaration => declaration.init)) return
          const assignments = declarationPath.node.declarations.filter(declaration => declaration.init)
            .map(declaration => t.assignmentExpression('=', t.cloneNode(declaration.id as t.Identifier), declaration.init!))
          const declaration = t.variableDeclaration('var', declarationPath.node.declarations.map(declarator => t.variableDeclarator(declarator.id)))
          if (declarationPath.parentPath.isForStatement() && declarationPath.key === 'init') {
            declarationPath.parentPath.insertBefore(declaration)
            declarationPath.replaceWith(assignments.length === 1 ? assignments[0] : t.sequenceExpression(assignments))
          } else {
            declarationPath.replaceWithMultiple([declaration, ...assignments.map(assignment => t.expressionStatement(assignment))])
          }
        },
      })
      body.scope.crawl()
      const references: NodePath<t.Identifier>[] = []
      body.traverse({
        Identifier(identifierPath) {
          const { node, parent } = identifierPath
          const isWrite = (t.isAssignmentExpression(parent) && parent.left === node) || t.isUpdateExpression(parent)
          if (!isWrite && !identifierPath.isReferencedIdentifier()) return
          // Compiler-generated identifiers (such as an inserted `undefined`) have
          // no source location and never resolve through the with object.
          if (node.name.startsWith('@') || node.extra?.vmIntrinsicArguments || !node.loc) return
          const name = (node.extra?.vmSourceName as string | undefined) ?? sourceName(node.name)
          if (name === undefined) return
          // A nested ordinary function owns its own `arguments`; an arrow or
          // the enclosing function still resolves through the with object.
          if (name === 'arguments' && argumentsResolveInside(identifierPath, body)) return
          const binding = identifierPath.scope.getBinding(node.name)
          if (binding && insideBody(binding.scope)) return
          references.push(identifierPath)
        },
      })
      // Pre-order collection reversed rewrites nested references before the
      // expressions that contain them, so no collected path goes stale.
      for (const identifierPath of references.reverse()) {
        const { node, parentPath } = identifierPath
        const name = t.stringLiteral(((node.extra?.vmSourceName as string | undefined) ?? sourceName(node.name))!)
        const strict = t.booleanLiteral(isStrictCode(identifierPath))
        const self = () => t.cloneNode(node)
        // `arguments` resolves lexically: mark the generated callback the same
        // way normalized arrows are marked so it creates no arguments binding.
        // Its own function expression would otherwise shadow the outer value.
        const isArguments = name.value === 'arguments'
        const fallback = (params: t.Identifier[], body: t.BlockStatement) => {
          const fn = t.functionExpression(null, params, body)
          if (isArguments) fn.extra = { ...fn.extra, scriptVmArrow: true }
          return fn
        }
        const read = () => fallback([], t.blockStatement([t.returnStatement(self())]))
        const write = () => {
          const value = t.identifier(nextId())
          return fallback([value], t.blockStatement([t.expressionStatement(t.assignmentExpression('=', self(), t.cloneNode(value)))]))
        }
        const staticExpression = (expression: t.Expression) =>
          fallback([], t.blockStatement([t.returnStatement(expression)]))
        // A callee record keeps the receiver of whichever environment resolves
        // the name, including an enclosing with statement's object.
        const calleeRecord = () => iteratorIntrinsic('WithCallee', [t.cloneNode(object), name, strict,
          staticExpression(iteratorIntrinsic('WithCalleeOf', [self()]))])
        const parent = parentPath!.node
        if (t.isAssignmentExpression(parent) && parent.left === node) {
          const call = (intrinsic: string, args: t.Expression[]) => iteratorIntrinsic(intrinsic, args)
          if (parent.operator === '=') {
            parentPath!.replaceWith(call('WithPut', [call('WithReference', [t.cloneNode(object), name]), parent.right, strict, write()]))
          } else {
            const reference = t.identifier(nextId())
            declareTempBindings(identifierPath, [reference])
            const resolve = t.assignmentExpression('=', t.cloneNode(reference), call('WithReference', [t.cloneNode(object), name]))
            const operator = parent.operator.slice(0, -1)
            // Resolve once, read the current value, then evaluate the right-hand side.
            parentPath!.replaceWith(['&&', '||', '??'].includes(operator)
              ? t.logicalExpression(operator as '&&' | '||' | '??', call('WithRead', [resolve, strict, read()]), call('WithPut', [t.cloneNode(reference), parent.right, strict, write()]))
              : call('WithPut', [resolve, t.binaryExpression(operator as t.BinaryExpression['operator'], call('WithRead', [t.cloneNode(reference), strict, read()]), parent.right), strict, write()]))
          }
        } else if (t.isUpdateExpression(parent)) {
          parentPath!.replaceWith(iteratorIntrinsic('WithUpdate', [t.cloneNode(object), name, strict, read(), write(),
            t.booleanLiteral(parent.operator === '++'), t.booleanLiteral(parent.prefix)]))
        } else if (t.isCallExpression(parent) && t.isIdentifier(parent.callee, { name: '@script-vm/intrinsic/WithCalleeOf' })) {
          parentPath!.replaceWith(calleeRecord())
        } else if (t.isCallExpression(parent) && parent.callee === node) {
          parentPath!.replaceWith(iteratorIntrinsic('WithInvoke', [calleeRecord(), ...(parent.arguments as t.Expression[])]))
        } else if (t.isUnaryExpression(parent, { operator: 'typeof' })) {
          parentPath!.replaceWith(iteratorIntrinsic('WithTypeof', [t.cloneNode(object), name, strict,
            staticExpression(t.unaryExpression('typeof', self()))]))
        } else if (t.isUnaryExpression(parent, { operator: 'delete' })) {
          parentPath!.replaceWith(iteratorIntrinsic('WithDelete', [t.cloneNode(object), name,
            staticExpression(t.unaryExpression('delete', self()))]))
        } else {
          identifierPath.replaceWith(iteratorIntrinsic('WithGet', [t.cloneNode(object), name, strict, read()]))
        }
      }
      path.replaceWith(t.blockStatement([
        t.variableDeclaration('const', [t.variableDeclarator(object, iteratorIntrinsic('WithObject', [path.node.object]))]),
        path.node.body,
      ]))
    } },
  })
}

export function normalizeAst(file: t.File, filename?: string, relativeImportMarker?: string): t.File {
  // Pass 1: Desugar destructuring, spread/rest, for-of/for-in/for-await-of, object methods, optional chaining, function params
  let desugarCounter = 0
  const reservedNames = new Set<string>()
  const nextId = () => {
    let name: string
    do { name = `_d${desugarCounter++}` } while (reservedNames.has(name))
    reservedNames.add(name)
    return name
  }
  let templateSiteCounter = 0

  // Record the script's own top-level declarations before desugaring adds
  // compiler temporaries, for GlobalDeclarationInstantiation in script output.
  if (file.program.sourceType === 'script') {
    traverse(file, { Program(path) {
      const declarations = { vars: [] as string[], functions: [] as string[], lexicals: [] as string[] }
      for (const [name, binding] of Object.entries(path.scope.bindings)) {
        if (binding.kind === 'var') declarations.vars.push(name)
        else if (binding.kind === 'hoisted') declarations.functions.push(name)
        else if (binding.kind === 'let' || binding.kind === 'const') declarations.lexicals.push(name)
      }
      file.program.extra = { ...file.program.extra, vmGlobalDeclarations: declarations }
      path.stop()
    } })
  }

  validateResourceDeclarations(file, filename)
  traverse(file, {
    // Canonicalize property names before destructuring and name inference.
    BigIntLiteral(path) {
      const parent = path.parent
      if ('key' in parent && parent.key === path.node && 'computed' in parent && !parent.computed) {
        path.replaceWith(atSource(t.stringLiteral(String(BigInt(path.node.value))), path.node))
      }
    },
  })
  inferFunctionNames(file)

  // Normalize parameters before object/class visitors move their method bodies.
  traverse(file, { Function(path) {
    // Establish a stable statement list before a child visitor introduces
    // temporaries. Replacing a concise body from that visitor detaches its path.
    if (path.isArrowFunctionExpression() && !t.isBlockStatement(path.node.body)) {
      path.node.body = t.blockStatement([t.returnStatement(path.node.body)])
    }
    normalizeFunctionParameters(path)
  } })
  traverse(file, { Identifier(path) { reservedNames.add(path.node.name) } })
  markWithCallees(file)
  // Names present before desugaring are user bindings; later nextId() names
  // are compiler temporaries unless recorded here as a renamed source binding.
  const userNames = new Set(reservedNames)
  const sourceNames = new Map<string, string>()

  // Computed property NamedEvaluation receives the already coerced key. Set
  // the class name during its definition so static members can observe or
  // replace it; naming the finished value would be too late.
  traverse(file, {
    ObjectProperty(path) {
      const { node } = path
      if (!node.computed || !t.isClassExpression(node.value) || node.value.id) return
      const key = t.identifier(nextId())
      node.key = t.assignmentExpression('=', t.cloneNode(key), iteratorIntrinsic('PropertyKey', [node.key as t.Expression]))
      node.value.extra = { ...node.value.extra, vmClassNameExpression: key }
      declareTempBindings(path, [key])
    },
  })

  traverse(file, {
    BigIntLiteral(path) {
      path.replaceWith(atSource(iteratorIntrinsic('BigInt', [t.stringLiteral(path.node.value)]), path.node))
    },
    TaggedTemplateExpression(path: any) {
      const node = path.node as t.TaggedTemplateExpression
      const quasis = node.quasi.quasis
      const cookedElements = quasis.map((q: t.TemplateElement) =>
        q.value.cooked != null ? t.stringLiteral(q.value.cooked) : t.unaryExpression('void', t.numericLiteral(0))
      )
      const rawElements = quasis.map((q: t.TemplateElement) =>
        t.stringLiteral(q.value.raw)
      )
      const stringsArg = t.callExpression(
        t.identifier('@script-vm/intrinsic/GetTemplateObject'),
        [
          t.numericLiteral(templateSiteCounter++),
          t.arrayExpression(cookedElements),
          t.arrayExpression(rawElements),
        ]
      )
      path.replaceWith(
        t.callExpression(node.tag, [stringsArg, ...(node.quasi.expressions as t.Expression[])])
      )
    },
    CatchClause(path) {
      const { param } = path.node
      if (!t.isObjectPattern(param) && !t.isArrayPattern(param)) return
      // The catch parameter environment encloses the block: bind the pattern
      // first, then run the original block nested so initializers cannot see
      // the block's own lexical declarations.
      const tempId = t.identifier(nextId())
      path.node.param = tempId
      path.node.body = t.blockStatement([
        t.variableDeclaration('let', [t.variableDeclarator(param, t.cloneNode(tempId))]),
        path.node.body,
      ])
    },
    VariableDeclaration(path) {
      const newStatements: t.Statement[] = []
      let modified = false
      for (const declarator of path.node.declarations) {
        if (t.isObjectPattern(declarator.id) || t.isArrayPattern(declarator.id)) {
          modified = true
          const tempId = t.identifier(nextId())
          newStatements.push(t.variableDeclaration('var', [t.variableDeclarator(tempId, declarator.init)]))
          desugarPattern(declarator.id, tempId, path.node.kind as 'var' | 'let' | 'const', newStatements, nextId)
        } else {
          newStatements.push(t.variableDeclaration(path.node.kind, [t.cloneNode(declarator, false)]))
        }
      }
      if (modified) {
        if (path.parentPath.isForStatement() && path.key === 'init') {
          newStatements.push(t.expressionStatement(t.unaryExpression('void', t.numericLiteral(0))))
          const init = t.doExpression(transparentBlock(newStatements))
          init.extra = { ...init.extra, vmLoopLexicalInit: path.node.kind !== 'var' }
          path.replaceWith(init)
        } else {
          path.replaceWithMultiple(newStatements)
        }
      }
    },


    AssignmentExpression(path) {
      if (t.isObjectPattern(path.node.left) || t.isArrayPattern(path.node.left)) {
        const statements: t.Statement[] = []
        const tempId = t.identifier(nextId())
        statements.push(t.variableDeclaration('var', [t.variableDeclarator(tempId, path.node.right)]))
        desugarAssignmentPattern(path.node.left as t.ObjectPattern | t.ArrayPattern, tempId, statements, nextId)
        if (path.parentPath.isExpressionStatement()) {
          path.parentPath.replaceWithMultiple(statements)
        } else {
          // An internal do-expression keeps evaluation in the original frame,
          // including yield/await and references to this/arguments.
          statements.push(t.expressionStatement(t.cloneNode(tempId)))
          path.replaceWith(t.doExpression(transparentBlock(statements)))
        }
      }
    },

    CallExpression: { exit(path) {
      const { node } = path
      const { callee } = node
      if (isChain(callee)) {
        path.replaceWith(desugarOptionalChain(path, callee, nextId, 'call'))
      } else if (t.isImport(callee)) {
        node.callee = t.identifier(node.arguments.length > 1
          ? '@script-vm/intrinsic/ImportWithOptions' : '@script-vm/intrinsic/DynamicImport')
      } else if (relativeImportMarker && t.isIdentifier(callee, { name: relativeImportMarker })) {
        node.callee = t.identifier('@script-vm/intrinsic/RelativeSpecifier')
      } else if (!t.isSuper(callee) && !(t.isMemberExpression(callee) && t.isSuper(callee.object))
        && node.arguments.some(arg => t.isSpreadElement(arg))) {
        const ref = callReference(callee as t.Expression, () => {
          const receiver = t.identifier(nextId())
          declareTempBindings(path, [receiver])
          return receiver
        })
        path.replaceWith(atSource(applyCall(ref.fn, ref.receiver, node.arguments as CallArgs), node))
      }
      path.skip()
    } },

    NewExpression: { exit(path) {
      if (!path.node.arguments.some(arg => t.isSpreadElement(arg))) return
      const args = buildConcatArgs(path.node.arguments as CallArgs)
      path.replaceWith(atSource(iteratorIntrinsic('Construct', [path.node.callee as t.Expression, args]), path.node))
      path.skip()
    } },

    ArrayExpression: { exit(path) {
      if (!path.node.elements.some(el => t.isSpreadElement(el))) return
      path.replaceWith(atSource(buildConcatArgs(path.node.elements as CallArgs), path.node))
      path.skip()
    } },

    ObjectExpression: { exit(path) {
      // Normalize every nonempty source literal, including data-only literals:
      // assignment cannot implement __proto__ and own-property definitions.
      if (path.node.properties.length === 0) return
      path.replaceWith(atSource(buildObjectLiteralSequence(path, path.node.properties, nextId), path.node))
      path.skip()
    } },

    'OptionalMemberExpression|OptionalCallExpression': { exit(path) {
      if (isChainContinuation(path)) return
      path.replaceWith(desugarOptionalChain(path, path.node as ChainNode, nextId))
      path.skip()
    } },

    UnaryExpression: { exit(path) {
      if (path.node.operator !== 'delete' || !isChain(path.node.argument)) return
      path.replaceWith(desugarOptionalChain(path, path.node.argument, nextId, 'delete'))
      path.skip()
    } },

    ForOfStatement(path) {
      if (!path.node.await) {
        const iterator = t.identifier(nextId())
        const value = t.identifier(nextId())
        const error = t.identifier(nextId())
        const left = path.node.left
        const binding = t.isVariableDeclaration(left)
          ? t.variableDeclaration(left.kind, [t.variableDeclarator(left.declarations[0].id, value)])
          : t.expressionStatement(t.assignmentExpression('=', left as t.LVal, value))
        const loop = t.whileStatement(t.booleanLiteral(true), t.blockStatement([
          t.variableDeclaration('var', [t.variableDeclarator(value, iteratorIntrinsic('IteratorStep', [iterator]))]),
          t.ifStatement(t.memberExpression(iterator, t.identifier('done')), t.breakStatement()),
          binding,
          path.node.body,
        ]))
        // Every contiguous label denotes this iteration statement, including
        // continue targets. Move the entire label set inside iterator cleanup.
        let replacementPath: typeof path | typeof path.parentPath = path
        let loopStatement: t.Statement = loop
        while (replacementPath.parentPath?.isLabeledStatement()) {
          replacementPath = replacementPath.parentPath
          loopStatement = t.labeledStatement(t.cloneNode((replacementPath.node as t.LabeledStatement).label), loopStatement)
        }
        const head = evaluateInHeadTdz(left, path.node.right, nextId)
        const replacement = [
          ...head.prelude,
          t.variableDeclaration('var', [t.variableDeclarator(iterator, iteratorIntrinsic('IteratorStart', [head.value]))]),
          t.tryStatement(t.blockStatement([loopStatement]),
            t.catchClause(error, t.blockStatement([
              t.expressionStatement(iteratorIntrinsic('IteratorClose', [iterator, t.booleanLiteral(true)])),
              t.throwStatement(error),
            ])),
            t.blockStatement([t.expressionStatement(iteratorIntrinsic('IteratorClose', [iterator]))])
          ),
        ]
        replacementPath.replaceWithMultiple(replacement)
        return
      }
      const iterator = t.identifier(nextId())
      const value = t.identifier(nextId())
      const error = t.identifier(nextId())
      const { left, right, body } = path.node
      const head = evaluateInHeadTdz(left, right, nextId)
      const binding = t.isVariableDeclaration(left)
        ? t.variableDeclaration(left.kind, [t.variableDeclarator(left.declarations[0].id, value)])
        : t.expressionStatement(t.assignmentExpression('=', left as t.LVal, value))

      // Fetch at the head, so even a labeled continue advances the iterator.
      // The body keeps its own block, distinct from each iteration's bindings.
      let loop: t.Statement = t.whileStatement(t.booleanLiteral(true), t.blockStatement([
        t.variableDeclaration('var', [t.variableDeclarator(value, iteratorIntrinsic('AsyncIteratorStep', [
          iterator, t.awaitExpression(iteratorIntrinsic('AsyncIteratorNext', [iterator])),
        ]))]),
        t.ifStatement(t.memberExpression(iterator, t.identifier('done')), t.breakStatement()),
        binding,
        body,
      ]))
      let replacementPath: typeof path | typeof path.parentPath = path
      while (replacementPath.parentPath?.isLabeledStatement()) {
        replacementPath = replacementPath.parentPath
        loop = t.labeledStatement(t.cloneNode((replacementPath.node as t.LabeledStatement).label), loop)
      }

      // Do not add an await on normal exhaustion or a missing async return.
      // Mark the iterator closed before calling return, including when it
      // throws. A pending body error takes precedence over any cleanup error.
      const close = () => t.ifStatement(
        iteratorIntrinsic('AsyncIteratorClose', [iterator]),
        t.expressionStatement(iteratorIntrinsic('AsyncIteratorClosed', [
          t.awaitExpression(t.memberExpression(iterator, t.identifier('closeResult'))),
        ]))
      )
      replacementPath.replaceWithMultiple([
        ...head.prelude,
        t.variableDeclaration('var', [t.variableDeclarator(iterator, iteratorIntrinsic('AsyncIteratorStart', [head.value]))]),
        t.tryStatement(t.blockStatement([loop]),
          t.catchClause(error, t.blockStatement([
            t.tryStatement(t.blockStatement([close()]), null, t.blockStatement([t.throwStatement(error)])),
          ])),
          t.blockStatement([close()])
        ),
      ])
    },

    ForInStatement(path) {
      // Annex B.3.6: a sloppy `for (var x = init in object)` assigns the
      // initializer once, before the object expression is evaluated.
      const left = path.node.left
      if (t.isVariableDeclaration(left) && left.kind === 'var' && left.declarations[0].init) {
        path.node.right = t.sequenceExpression([
          t.assignmentExpression('=', t.cloneNode(left.declarations[0].id) as t.LVal, left.declarations[0].init),
          path.node.right,
        ])
        left.declarations[0].init = null
      }
      // A host iterator preserves inherited enumeration, shadowing and deletion
      // semantics while the VM still executes every user-visible loop body.
      path.replaceWith(t.forOfStatement(
        path.node.left,
        iteratorIntrinsic('EnumerateKeys', [path.node.right]),
        path.node.body
      ))
    },
  })

  // Lower classes before arrows so lexical captures also visit computed class
  // keys. Method bodies remain ordinary function boundaries in this pass.
  traverse(file, {
    ClassDeclaration(path) {
      const node = path.node
      const className = node.id ? node.id.name : '_AnonymousClass'
      const classId = t.identifier(className)
      path.replaceWith(
        t.variableDeclaration('let', [t.variableDeclarator(classId, buildClassEvaluation(node, classId, nextId()))])
      )
    },
    ClassExpression(path) {
      const node = path.node
      const className = node.id ? node.id.name : '_AnonymousClass'
      const classId = t.identifier(className)
      path.replaceWith(buildClassEvaluation(node, classId, nextId()))
    },
  })

  // Normalize arrows and catch clause bindings after class lexical evaluation.
  const arrowCaptures = new WeakMap<t.Node, { thisId?: t.Identifier; newTargetId?: t.Identifier }>()

  function captureLexical(path: NodePath<t.ThisExpression | t.MetaProperty>, kind: 'thisId' | 'newTargetId') {
    if (!path.getFunctionParent()?.isArrowFunctionExpression()) return
    // Inner arrows are still arrows when their references are visited. Walk
    // through the entire chain to the first real receiver/constructor frame.
    const owner = path.findParent(parent => parent.isProgram() || parent.isFunction() && !parent.isArrowFunctionExpression())
    if (!owner) return
    const body = owner.isProgram() ? owner.node.body : (owner.node as t.FunctionExpression).body.body
    const captures = arrowCaptures.get(owner.node) ?? {}
    if (!captures[kind]) {
      captures[kind] = t.identifier(nextId())
      arrowCaptures.set(owner.node, captures)
      body.unshift(t.variableDeclaration('var', [t.variableDeclarator(t.cloneNode(captures[kind]), t.cloneNode(path.node))]))
    }
    path.replaceWith(atSource(t.cloneNode(captures[kind]), path.node))
  }

  traverse(file, {
    ThisExpression(path) { captureLexical(path, 'thisId') },
    MetaProperty(path) {
      if (path.node.meta.name === 'new' && path.node.property.name === 'target') captureLexical(path, 'newTargetId')
    },
    ArrowFunctionExpression: { exit(path) {
      const { node } = path
      // The VM resolves arguments through the live lexical binding. A concise
      // method wrapper also keeps the converted arrow non-constructable.
      const fn = t.functionExpression(null, node.params, node.body as t.BlockStatement, false, node.async)
      fn.extra = { ...node.extra, scriptVmMethod: true, scriptVmArrow: true }
      path.replaceWith(atSource(fn, node))
      path.skip()
    } },
    CatchClause(path) {
      if (path.node.param && t.isIdentifier(path.node.param)) {
        const name = path.node.param.name
        // Annex B.3.5: `var e` in `catch (e)` initializes the parameter but
        // still declares `e` in the enclosing var scope, which renaming the
        // parameter's binding would otherwise remove.
        let redeclared = false
        path.get('body').traverse({
          Function(inner) { inner.skip() },
          VariableDeclaration(declaration) {
            if (declaration.node.kind === 'var' && declaration.node.declarations.some(item => t.isIdentifier(item.id, { name }))) redeclared = true
          },
        })
        const nextName = nextId()
        sourceNames.set(nextName, name)
        path.scope.rename(name, nextName)
        if (redeclared) declareTempBindings(path, [t.identifier(name)])
      }
    },
  })

  desugarWithStatements(file, nextId, name => sourceNames.get(name) ?? (userNames.has(name) ? name : undefined))
  validateNormalizedSyntax(file, filename)
  return file
}

/** Whether a position evaluates inside a function body. Babel's
 * `getFunctionParent()` also reports the method that owns a computed key, but a
 * computed key runs in the enclosing scope, so it is not a function boundary. */
export function isInsideFunctionBody(path: NodePath): boolean {
  let current: NodePath = path
  while (current.parentPath) {
    const parent = current.parentPath
    if (parent.isFunction() && current.key !== 'key') return true
    current = parent
  }
  return false
}

/** One-based location of the first module-level await, including for-await. */
export function findTopLevelAwait(file: t.File): { line: number; column: number } | undefined {
  let found: { line: number; column: number } | undefined
  const record = (node: t.Node) => {
    if (found) return
    const start = node.loc?.start
    found = { line: start?.line ?? 1, column: (start?.column ?? 0) + 1 }
  }
  traverse(file, {
    AwaitExpression(path) {
      if (isInsideFunctionBody(path)) return
      record(path.node)
      path.stop()
    },
    ForOfStatement(path) {
      if (!path.node.await || isInsideFunctionBody(path)) return
      record(path.node)
      path.stop()
    },
  })
  return found
}

/** One-based location of the first `import.meta` use. */
export function findImportMeta(file: t.File): { line: number; column: number } | undefined {
  let found: { line: number; column: number } | undefined
  t.traverseFast(file, node => {
    if (found || !t.isMetaProperty(node) || node.meta.name !== 'import') return
    const start = node.loc?.start
    found = { line: start?.line ?? 1, column: (start?.column ?? 0) + 1 }
  })
  return found
}

/**
 * A module instance factory is parsed as an async generator so top-level await
 * and for-await are legal while normalization rewrites them. Turn it back into
 * a sync generator whose awaits yield a marker the host wrapper settles; the
 * sync steps keep lexical export publication in lockstep with evaluation.
 */
export function liftModuleInstanceAwait(file: t.File, instanceIdentifier: string, bridgeIdentifier: string): void {
  let factory: NodePath<t.FunctionExpression> | undefined
  traverse(file, {
    VariableDeclarator(path) {
      if (!t.isIdentifier(path.node.id, { name: instanceIdentifier })) return
      const init = path.get('init')
      if (!init.isCallExpression()) return
      const callee = init.get('callee')
      if (!callee.isFunctionExpression()) return
      factory = callee
      path.stop()
    },
  })
  if (!factory) throw new Error('Missing module factory for top-level await')
  if (!factory.node.generator) throw new Error('Module factory is not a generator')
  if (!factory.node.async) return
  factory.traverse({
    // Nested function bodies are separate await boundaries, but a computed
    // key evaluates in the factory and must still be lifted.
    Function(inner) {
      for (const param of inner.get('params')) (param as NodePath).skip()
      inner.get('body').skip()
    },
    AwaitExpression(path) {
      path.replaceWith(t.yieldExpression(t.callExpression(
        t.memberExpression(t.identifier(bridgeIdentifier), t.identifier('await')),
        [path.node.argument],
      )))
      path.skip()
    },
  })
  factory.node.async = false
}

/** Check original inputs before bundling or a loop/pattern rewrite moves the
 * declaration. A plain lexical binding would silently omit disposal. */
export function validateResourceDeclarations(file: t.File, filename?: string): void {
  t.traverseFast(file, node => {
    if (t.isVariableDeclaration(node) && (node.kind === 'using' || node.kind === 'await using')) {
      unsupportedSyntax(node, node.kind + ' declaration', filename)
    }
  })
}

/** Fail before IR generation if a source subtree missed a normalization pass. */
export function validateNormalizedSyntax(file: t.File, filename?: string): void {
  t.traverseFast(file, node => {
    if (!isChain(node) && !t.isSpreadElement(node) && !t.isRestElement(node)
      && !t.isArrayPattern(node) && !t.isObjectPattern(node) && !t.isBigIntLiteral(node)
      && !t.isTaggedTemplateExpression(node) && !t.isArrowFunctionExpression(node)
      && !t.isForOfStatement(node) && !t.isForInStatement(node)) return
    unsupportedSyntax(node, node.type, filename)
  })
}

function unsupportedSyntax(node: t.Node, feature: string, filename?: string): never {
  const start = node.loc?.start
  throw new CompileError(`Unable to normalize ${feature} before bytecode generation`, {
    code: 'UNSUPPORTED_FEATURE', stage: 'normalize', filename, line: start?.line,
    column: start ? start.column + 1 : undefined,
  })
}
