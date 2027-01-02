/**
 * npm run check:spec-ports — no spec, and no helper of the specs, listens on a port written in its source (#1655).
 *
 * A fixed port can be held by anything on the machine: another project, a second run of the suite, or an outgoing connection that got it as its local port. The
 * spec then fails with EADDRINUSE before it checks anything (#963, #1654). `server.listen(0, …)` has the system pick a free one, which `server.address().port` gives.
 *
 * What is refused, in the TypeScript and JavaScript files under `src/__tests__` (fixtures aside):
 * - `listen` with a number, a constant of the file that holds one, or `{ port: <number> }`;
 * - a function of the file that hands one of its parameters to `listen`, called with such a number;
 * - the same call inside a text, which is code a spec gives to a child process.
 *
 * A port that is only named, in an address or in a value that is compared, is no listening port and is left alone. So is one that comes from another file, which this
 * check does not follow.
 */
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, resolve } from 'path'
import ts from 'typescript'

const IN_TEXT = /\.listen\(\s*(?:\{[^}]*\bport:\s*)?([1-9]\d*)/g

type Ported = { line: number; port: number }

/** `value`, `value as T`, `(value)`: the value. */
function bare(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ? bare(node.expression) : node
}

/** The listening ports written in a source, 0 aside. */
export function fixedPorts(source: string, fileName = 'source.ts'): Ported[] {
  const kind = /\.[cm]?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
  const constants = new Map<string, ts.Expression>()
  const calls: ts.CallExpression[] = []
  const found: Ported[] = []
  const report = (at: number, port: number): void => void found.push({ line: file.getLineAndCharacterOfPosition(at).line + 1, port })

  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && node.parent.flags & ts.NodeFlags.Const) constants.set(node.name.text, node.initializer)
    if (ts.isCallExpression(node)) calls.push(node)
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      for (const match of node.text.matchAll(IN_TEXT)) report(node.getStart(file), Number(match[1]))
    }
    ts.forEachChild(node, collect)
  }
  collect(file)

  const portOf = (argument: ts.Expression | undefined, depth = 0): number | undefined => {
    if (!argument || depth > 5) return undefined
    const value = bare(argument)
    if (ts.isNumericLiteral(value)) return Number(value.text)
    if (ts.isStringLiteralLike(value)) return /^\d+$/.test(value.text) ? Number(value.text) : undefined
    return ts.isIdentifier(value) ? portOf(constants.get(value.text), depth + 1) : undefined
  }
  /** The expression `listen` takes as its port: its first argument, or the `port` of its options. */
  const listened = (argument: ts.Expression | undefined): ts.Expression | undefined => {
    if (!argument) return undefined
    const value = bare(argument)
    if (!ts.isObjectLiteralExpression(value)) return value
    for (const property of value.properties) {
      if (ts.isPropertyAssignment(property) && property.name.getText(file) === 'port') return property.initializer
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'port') return property.name
    }
    return undefined
  }

  /** The functions of the file that listen on one of their parameters, and which one. */
  const opens = new Map<string, number>()
  const portArgument = (call: ts.CallExpression): ts.Expression | undefined => {
    if (ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'listen') return listened(call.arguments[0])
    const index = ts.isIdentifier(call.expression) ? opens.get(call.expression.text) : undefined
    return index === undefined ? undefined : call.arguments[index]
  }
  const nameOf = (fn: ts.SignatureDeclaration): string | undefined => {
    if (ts.isFunctionDeclaration(fn)) return fn.name?.text
    return ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : undefined
  }
  const learn = (call: ts.CallExpression): boolean => {
    const argument = portArgument(call)
    if (!argument || !ts.isIdentifier(bare(argument))) return false
    const wanted = (bare(argument) as ts.Identifier).text
    for (let node: ts.Node = call; node.parent; node = node.parent) {
      if (!ts.isFunctionDeclaration(node) && !ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) continue
      const index = node.parameters.findIndex(({ name }) => ts.isIdentifier(name) && name.text === wanted)
      if (index < 0) continue
      const name = nameOf(node)
      if (!name || opens.has(name)) return false
      opens.set(name, index)
      return true
    }
    return false
  }
  while (calls.filter(learn).length > 0);

  for (const call of calls) {
    const port = portOf(portArgument(call))
    if (port) report(call.getStart(file), port)
  }
  return found.sort((a, b) => a.line - b.line)
}

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) return entry === 'fixtures' || entry === 'node_modules' ? [] : sources(path)
    return /\.[cm]?[jt]s$/.test(entry) ? [path] : []
  })
}

/** The spec of this check: its examples are the code that is refused. */
const OWN_SPEC = 'unit/ci/spec-ports.spec.ts'

/** One line for each fixed port of the specs of a repository. */
export function specPortOffences(root: string): string[] {
  const specs = join(root, 'src/__tests__')
  const checked = sources(specs).filter((path) => path !== join(specs, OWN_SPEC))
  return checked.flatMap((path) => fixedPorts(readFileSync(path, 'utf8'), path).map(({ line, port }) => `${relative(root, path)}:${line}: listens on the fixed port ${port}`))
}

if (require.main === module) {
  const offences = specPortOffences(resolve(__dirname, '..'))
  if (offences.length > 0) {
    console.error(`${offences.join('\n')}\n\nListen on port 0 and read the port the system gave from server.address(): any program of the machine can hold a fixed one.`)
    process.exitCode = 1
  } else console.log('No spec listens on a fixed port.')
}
