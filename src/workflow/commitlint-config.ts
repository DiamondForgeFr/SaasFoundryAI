import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { overlaysPath } from '../types'
import { ticketSource, type TicketKeyStyle } from './ticket-key'

/**
 * What the ticket key grammar (#1575) changes in the files the CLI generates: the commitlint configuration, the commit format of the manifest, and the
 * sentences of the instructions that show it. Number style returns every text as it is shipped. `sf new`, `sf update` and `sf workflow set-ticket-key`
 * all come here, so that an update never offers a project the number template back.
 */

/** The commitlint configuration the CLI ships. The one of each generated repository is this file, byte for byte. */
export const SHIPPED_COMMITLINT_CONFIG = resolve(overlaysPath, 'monorepo/root/commitlint.config.mjs')

/** The names a generated project gives it (a multirepo web app has the `.js` one). */
export const COMMITLINT_CONFIG_NAMES = ['commitlint.config.mjs', 'commitlint.config.js'] as const

/** The files that show the commit format in a sentence of the scaffold. */
export const COMMIT_FORMAT_TEXTS = ['AGENTS.md', 'README.md'] as const

const SCOPE_TEST = 'if (scope === undefined || /^#\\d+$/.test(scope)) return [true]'
const SCOPE_MESSAGE = '`the scope must be the number of an existing ticket, as (#123): (${scope}) is not one. ` +'
const HEADER_PATTERN = 'headerPattern: /^(\\w*)\\(#(\\d+)\\): (.*)$/,'

/** The shipped configuration in the style of the project. Throws when the shipped file no longer holds what the key style replaces: never half-rendered. */
export function renderCommitlintConfig(shipped: string, key: TicketKeyStyle): string {
  if (key.style === 'number') return shipped
  const ticket = ticketSource(key, '\\d+')
  const replacements: [string, string][] = [
    [
      SCOPE_TEST,
      [
        `if (scope === undefined || /^${ticket}$/.test(scope)) {`,
        '            // A `#` command in a commit header acts on the issue it names. Only the ` (#<pull request>)` GitHub adds to a squashed commit passes.',
        "            if (!(header ?? '').replace(/ \\(#\\d+\\)$/, '').includes('#')) return [true]",
        "            return [false, 'the header must not hold a #, except the (#<pull request>) GitHub adds at its end']",
        '          }'
      ].join('\n')
    ],
    [SCOPE_MESSAGE, `\`the scope must be the key of an existing ticket, as (${key.projectKey}-123): (\${scope}) is not one. \` +`],
    [HEADER_PATTERN, `headerPattern: /^(\\w*)\\((${ticket})\\): (.*)$/,`]
  ]
  return replacements.reduce((text, [from, to]) => {
    const parts = text.split(from)
    if (parts.length !== 2) throw new Error(`The shipped commitlint configuration holds ${parts.length - 1} times, not once: ${from}`)
    return parts.join(to)
  }, shipped)
}

/** A scope that holds a ticket placeholder with no `#`: `(N)`, `({N})`, `(<ticket>)`. */
const KEY_SCOPE = /\((?=[<{]?(?:N|ticket|number|issue-number|ticket-number)[>}]?\))/g

/**
 * `workflow.commitFormat.pattern` in the style of the project: `type(#N): …`, or `type(N): …` with keys. Pure and idempotent. A pattern whose ticket is
 * not told apart (no `(#`, or several) is returned as it is. The project key is never written in it: `sf feedback` sends the pattern.
 */
export function commitPatternInStyle(pattern: string, style: TicketKeyStyle['style']): string {
  const numbered = pattern.split('(#')
  if (style === 'key') return numbered.length === 2 ? numbered.join('(') : pattern
  if (numbered.length !== 1 || pattern.match(KEY_SCOPE)?.length !== 1) return pattern
  return pattern.replace(KEY_SCOPE, '(#')
}

const NUMBER_SENTENCES = ['`<type>(#<ticket>): <description>` with the ticket number', '`<type>(#<ticket>): <description>`'] as const
const KEY_SENTENCES = ['`<type>(<ticket>): <description>` with the ticket key', '`<type>(<ticket>): <description>`'] as const

/** The sentences of the scaffold that show the commit format, in the style of the project. Everything else in the text stays. */
export function commitSentencesInStyle(text: string, style: TicketKeyStyle['style']): string {
  const [from, to] = style === 'key' ? [NUMBER_SENTENCES, KEY_SENTENCES] : [KEY_SENTENCES, NUMBER_SENTENCES]
  return from.reduce((result, sentence, index) => result.split(sentence).join(to[index]), text)
}

/** Puts freshly rendered repositories in the style of the project. Number style writes nothing: the templates are in number style. */
export async function renderTicketKeyFiles(directories: readonly string[], key: TicketKeyStyle): Promise<void> {
  if (key.style === 'number') return
  const rewrite = async (path: string, render: (content: string) => string): Promise<void> => {
    const content = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (content !== undefined) await writeFile(path, render(content))
  }
  for (const directory of directories) {
    for (const name of COMMITLINT_CONFIG_NAMES) await rewrite(join(directory, name), (content) => renderCommitlintConfig(content, key))
    for (const name of COMMIT_FORMAT_TEXTS) await rewrite(join(directory, name), (content) => commitSentencesInStyle(content, 'key'))
  }
}
