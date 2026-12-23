import { isUnsafe, printable } from '../../ci/usage-core'

/**
 * The words about what other people wrote. A check name comes from a workflow file that anyone who can open a pull request edits, an advisory and a
 * package from a report the pull request's own job wrote, a path from its diff: none of them reaches a terminal, a ticket or a JSON consumer as it came.
 * A character a terminal acts on (the escape that opens a sequence, a control, a bidirectional override, a zero-width mark) becomes `?` and the text is
 * cut, the same rule as `sf ci report` (`printable`).
 */
export const clean = (text: string, max = 200): string => printable(text, max)

/** Does the text hold a character a terminal acts on? A report field that does is not a report this command reads. */
export function hasUnsafeCharacter(text: string): boolean {
  for (const char of text) if (isUnsafe(char.codePointAt(0) ?? 0)) return true
  return false
}

/** A check name as MoltenTerm compares it: spaces collapsed, case ignored. */
export const normalizeCheck = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase()

/** A text as a regular expression: every syntax character escaped, and nothing else (the `-` is no escape outside a class in the `u` mode). */
const escapeRegExp = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
/** A character inside a `[...]` class. */
const escapeClassChar = (char: string): string => char.replace(/[\\\]^[-]/g, '\\$&')

/**
 * A pattern of `security.scan.checks` as a test: `*` stands for any text, everything else is itself, and case and runs of spaces do not count. No other
 * character of the pattern is special, so a check named `build [x86]` is that name.
 */
export function checkMatcher(pattern: string): (name: string) => boolean {
  const source = normalizeCheck(pattern).split('*').map(escapeRegExp).join('[\\s\\S]*')
  const test = new RegExp(`^${source}$`)
  return (name) => test.test(normalizeCheck(name))
}

/**
 * A glob of `security.scan.report.artifact` or `security.scan.dependencyfiles` as a test, with Go's `path.Match` rules that MoltenTerm validates the
 * declaration with: `*` is any run of characters but `/`, `?` is one such character, `[a-z]` and `[^a-z]` are classes, `\` escapes the next character.
 * `**` stands for any text, `/` included, so that `vendor/**` names a whole directory. An invalid pattern matches nothing.
 */
export function globMatcher(pattern: string): (text: string) => boolean {
  const chars = Array.from(pattern)
  let source = ''
  let index = 0
  while (index < chars.length) {
    const char = chars[index]
    if (char === '*') {
      if (chars[index + 1] === '*') {
        while (chars[index] === '*') index++
        source += '[\\s\\S]*'
      } else {
        index++
        source += '[^/]*'
      }
    } else if (char === '?') {
      index++
      source += '[^/]'
    } else if (char === '\\') {
      if (index + 1 >= chars.length) return () => false
      source += escapeRegExp(chars[index + 1])
      index += 2
    } else if (char === '[') {
      index++
      let negate = false
      if (chars[index] === '^') {
        negate = true
        index++
      }
      let body = ''
      let items = 0
      for (;;) {
        if (index >= chars.length) return () => false
        if (chars[index] === ']' && items > 0) {
          index++
          break
        }
        const low = classChar(chars, index)
        if (low === undefined) return () => false
        index = low.next
        body += escapeClassChar(low.char)
        if (chars[index] === '-') {
          const high = classChar(chars, index + 1)
          if (high === undefined) return () => false
          index = high.next
          body += `-${escapeClassChar(high.char)}`
        }
        items++
      }
      source += `[${negate ? '^' : ''}${body}]`
    } else {
      source += escapeRegExp(char)
      index++
    }
  }
  let test: RegExp
  try {
    test = new RegExp(`^${source}$`, 'u')
  } catch {
    return () => false
  }
  return (text) => test.test(text)
}

/** The one, possibly escaped, character of a class at `at`, and where the next begins; `undefined` where Go reports a bad pattern. */
function classChar(chars: string[], at: number): { char: string; next: number } | undefined {
  if (at >= chars.length || chars[at] === '-' || chars[at] === ']') return undefined
  let next = at
  if (chars[next] === '\\') {
    next++
    if (next >= chars.length) return undefined
  }
  const char = chars[next]
  next++
  return next >= chars.length ? undefined : { char, next }
}
