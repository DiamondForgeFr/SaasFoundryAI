/**
 * What rule R3 of the guard hook (`tool-call-guard.ts`) reads for a Jira project (#1582): a `curl` call to the Jira REST API, or an `acli` call, that puts
 * `nature:internal` or `nature:bundled-pr` on a ticket. Like `git-push.ts` it is pure: the words of the line in, a yes or a no out.
 *
 * The body decides, not the method: `-X PUT`, `-sXPOST`, `--json` and `--request` are then one case. A body that is JSON is read as JSON, and only a value
 * under `labels` counts, so that a comment, a description or a search that quotes the label passes, and so does a `remove`. A body that is not JSON once the
 * variables of the line are replaced (an unquoted `$ID`, a `$(cat <<EOF …)`, a `jq` program) is read by its text, on stricter terms.
 *
 * The content of a file is out of reach. When a call sends one (`-d @file`, `-d @-`, `--from-json`), or a value the line does not give, the commands before
 * it on the same line are read instead: `echo '{…}' | curl -d @- …` is refused, and a file written by an earlier call is not seen, which the docs say.
 *
 * Time: a host kills a hook that is slow, and the call then goes through. So every pattern here is linear on any text. A text is first brought to one space
 * and one quote in a row (`plain`), and the patterns that search it repeat nothing but what stops at the mark they start with. Keep it so: two repeats of
 * the same character side by side, or a repeat a search can enter at every place, is a way past the whole guard. The spec measures it.
 */

/** The nature labels that are the developer's to give, inside a longer pattern, on a text brought to one space in a row. */
const LABEL = 'nature ?: ?(?:internal|bundled-pr)'
const ONLY_LABEL = new RegExp(`^${LABEL}$`, 'i')
/** The label as a value of its own in a plain text: quoted, between the marks of a list, or after the path of `setpath([…]; …)`, never a word of a sentence. */
const LABEL_IN_TEXT = new RegExp(`(?:^|["[,:{=|/]) ?${LABEL} ?(?=$|["\\],}|/])|\\]; ?${LABEL} ?\\)`, 'i')
const LABEL_REMOVED = new RegExp(`remove"? ?: ?\\[? ?"? ?${LABEL}`, 'gi')
/** The label handed to `jq --arg` or to a `%s` of `printf` inside a quoted `$(…)`, which the tokeniser leaves as one word. */
const LABEL_ARGUMENT = new RegExp(`(?:--arg \\w+|%s[^%\\s]*) "?${LABEL}(?![\\w-])`, 'i')
/** `labels` as the key of a JSON text or of a `jq` program: `"labels":`, `labels:`, `.labels +=`, `.labels[0] =`, `setpath(…)`. JQL writes `labels =`, which is none of them. */
const LABELS_KEY = /labels"?\]? ?(?::|\+=|\|=|\[ ?-?\d+ ?\] ?\|?=(?!=))|\bsetpath ?\(/i

/** What takes a label away: `remove:`, and in a `jq` program `-=`, `- [`, `!=` and `del(`. */
const REMOVES = /remove"? ?:|-=|- ?[[$]|!=|\bdel ?\(/i
/** What gives one: the words `add` and `set`, `setpath(`, `+=`, `+ [`, and a plain list, a value (its quotes lost in a quoted `$(…)`) or a `(` under `labels` or `labels[0]`. */
const GIVES = /\b(?:add|set)\b|\bsetpath ?\(|\+=|\+ ?[[$"]|labels"?\]? ?(?:\[ ?-?\d+ ?\] ?)?(?:[:=]|\|=) ?(?:\[ ?[^{\] ]|["$(]|nature)/i

/** A text with its JSON escapes read, one space where it has several, and one `"` for any run of quotes and backslashes. */
const plain = (text: string): string =>
  text
    .replace(/\\u([0-9a-f]{4})/gi, (_all, code: string) => String.fromCharCode(parseInt(code, 16)))
    .replace(/\s+/g, ' ')
    .replace(/["'\\]+/g, '"')

/** Whether a value is one of the labels, or a `nature:` whose end the line does not say (`nature:$KIND`). */
function isLabel(value: string): boolean {
  const text = value.trim().replace(/\s+/g, ' ')
  return ONLY_LABEL.test(text) || (/^nature ?:/i.test(text) && text.includes('$'))
}

/** Whether a plain text only takes labels away. A form that does both, or that cannot be told, does not count: a removal written as JSON is read as JSON. */
const onlyRemoves = (text: string): boolean => REMOVES.test(text) && !GIVES.test(text)

/** The JSON a word holds, alone or behind an option or a name (`-d{…}`, `BODY={…}`), or `undefined`. A `jq` program that ends in a list (`.labels += ["x"]`) is no JSON. */
function jsonOf(text: string): { value: unknown } | undefined {
  const start = text.search(/[{[]/)
  if (start === -1 || !/^(?:-[\w-]*=?|\w+\+?=)?$/.test(text.slice(0, start).trim())) return undefined
  try {
    return { value: JSON.parse(text.slice(start)) as unknown }
  } catch {
    return undefined
  }
}

/**
 * Whether a JSON body gives a ticket a label that `matches`: a value under `labels`, except in a `remove` or in a bulk edit that removes. Read with a stack of
 * its own: a deep body must not end the hook.
 */
function jsonGives(root: unknown, matches: (value: string) => boolean): boolean {
  // a bare list of texts, which a later command puts under `labels`
  const list = Array.isArray(root) && root.every((item) => typeof item === 'string')
  const stack: { value: unknown; labels: boolean }[] = [{ value: root, labels: list }]
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { value, labels } = entry
    if (typeof value === 'string') {
      if (labels && matches(value)) return true
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push({ value: item, labels })
    } else if (value !== null && typeof value === 'object') {
      const fields = Object.entries(value)
      // `POST /bulk/issues/fields`: `{"labels": [{"name": …}], "bulkEditMultiSelectFieldOption": "REMOVE"}`
      if (fields.some(([key, option]) => key === 'bulkEditMultiSelectFieldOption' && typeof option === 'string' && option.startsWith('REMOVE'))) continue
      for (const [key, item] of fields) {
        if (labels && key === 'remove') continue
        stack.push({ value: item, labels: labels || key.toLowerCase() === 'labels' })
      }
    }
  }
  return false
}

/** Whether a text that is not JSON gives one of the labels under a `labels` key. */
function textGivesLabel(written: string): boolean {
  const text = plain(written)
  if (onlyRemoves(text)) return false
  const kept = text.replace(LABEL_REMOVED, '')
  const key = LABELS_KEY.exec(kept)
  return (key !== null && LABEL_IN_TEXT.test(kept.slice(key.index + key[0].length - 1))) || (kept.includes('$(') && LABEL_ARGUMENT.test(kept))
}

/** Whether a text of another command of the line can be what a hidden body is made of: JSON that gives the label, or the label as a value of its own. */
function carriesLabel(text: string): boolean {
  if (!/nature/i.test(text) && !text.includes('\\u')) return false
  const json = jsonOf(text)
  return json ? jsonGives(json.value, isLabel) : LABEL_IN_TEXT.test(plain(text).replace(LABEL_REMOVED, ''))
}

// ───────────────────────────────────────────────────────────────────────────
// The line
// ───────────────────────────────────────────────────────────────────────────

/** One command of the line, as the guard reads it. */
export interface LineCommand {
  words: readonly string[]
  bodies: readonly string[]
  /** The `NAME=value` words that set a variable. */
  assignments: readonly string[]
  /** The command only reads or filters, or holds other commands that are read on their own: its words are not what a later body is made of. */
  silent: boolean
}

export interface LineReading {
  /** The words and bodies of each command, with the variables the line sets before it replaced. */
  commands: { words: string[]; bodies: string[] }[]
  /** The first and the last command whose text carries one of the labels. */
  firstCarrier: number
  lastCarrier: number
}

/** How much text the variables of a line may add: a line written to make them grow (`B=$A$A`, again and again) stops being replaced there. */
const MAX_EXPANSION = 256 * 1024

/** Replace the variables a line sets (`L=nature:internal; curl … "$L"`), which a shell does before the call runs, and find the commands that carry a label. */
export function readLine(commands: readonly LineCommand[]): LineReading {
  const variables = new Map<string, string>()
  let left = MAX_EXPANSION
  const expand = (text: string): string =>
    text.includes('$')
      ? text.replace(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?::?[-=]([^{}]*))?\})/g, (written: string, plain?: string, braced?: string, fallback?: string) => {
          const value = variables.get(plain ?? braced ?? '') ?? fallback
          if (value === undefined || value.length > left) return written
          left -= value.length
          return value
        })
      : text
  const reading: LineReading = { commands: [], firstCarrier: Infinity, lastCarrier: -1 }
  commands.forEach((command, index) => {
    // an unquoted variable is several words to a shell: read so where it names the program or starts with an option (`$CURL`, `$OPTIONS`)
    const words = command.words.flatMap((word, place) => {
      const text = expand(word)
      return text !== word && /^\$\{?\w+\}?$/.test(word) && (place === 0 || text.startsWith('-')) ? text.split(/\s+/).filter((part) => part !== '') : [text]
    })
    const bodies = command.bodies.map(expand)
    reading.commands.push({ words, bodies })
    for (const assignment of command.assignments) {
      const [, name, append, value] = /^([A-Za-z_]\w*)(\+?)=(.*)$/s.exec(assignment) ?? []
      if (name !== undefined) variables.set(name, `${append ? (variables.get(name) ?? '') : ''}${expand(value)}`)
    }
    const texts = [...words, ...bodies]
    if (!command.silent && texts.some(carriesLabel) && !onlyRemoves(plain(texts.join(' ')))) {
      reading.firstCarrier = Math.min(reading.firstCarrier, index)
      reading.lastCarrier = index
    }
  })
  return reading
}

/** A call to `curl` or `acli`, its variables replaced. */
export interface ClientCall {
  args: readonly string[]
  bodies: readonly string[]
  /** The line gives the call more words than it writes: `xargs` in front of it, or a backtick that cuts it. */
  open: boolean
  /** A command before this one on the line carries a label. */
  before: boolean
  /** A command of the line, before or after, carries one: what an unquoted `$(…)` or `<(…)` holds is read as the commands after it. */
  anywhere: boolean
  /** What `xargs` replaces by the words it reads (`-I{}`). */
  placeholders: readonly string[]
}

/** The placeholders of the `xargs` a command is written behind: `-I{}`, `-I {}`, `-J %`, `-0I%`, `-i` and `--replace`, which mean `{}` alone. */
export function placeholdersOf(written: readonly string[]): string[] {
  return written.flatMap((word, index) => {
    const [, option, attached] = /^(-[0oprtx]*[IJi]|--replace)(?:=?)(.*)$/s.exec(word) ?? []
    if (option === undefined) return []
    const value = attached || (/[IJ]$/.test(option) ? written[index + 1] : '{}')
    return value ? [value] : []
  })
}

// ───────────────────────────────────────────────────────────────────────────
// `curl`
// ───────────────────────────────────────────────────────────────────────────

/** The one-letter options of curl that take no value, which may stand in front of another in one word (`-sSd`, `-sXPUT`). */
const FLAGS = '[#0-9aBfgGiIjJklLMnNOpqRsSvZ]*'
const DATA_OPTION = new RegExp(`^(?:-${FLAGS}d|--(?:expand-)?(?:data|json)[a-z-]*)$`)
const DATA_ATTACHED = new RegExp(`^(?:-${FLAGS}d|--(?:expand-)?(?:data|json)[a-z-]*=)(.+)$`, 's')
const UPLOAD_OR_CONFIG = new RegExp(`^(?:-${FLAGS}[TK].*|--(?:upload-file|config)(?:=.*)?|--expand-.*)$`, 's')
const CONFIG = new RegExp(`^(?:-${FLAGS}K.*|--config(?:=.*)?)$`, 's')
/** The options whose value is never the address: a `$TOKEN` after one of them is not a hidden address. */
const OTHER_VALUE = new RegExp(
  `^(?:-${FLAGS}[AbcDeEFHmoPQrtTuUwxXyYzK]|--(?:user|header|user-agent|referer|cookie|cookie-jar|output|write-out|request|max-time|connect-timeout|retry|cacert|cert|key|proxy|config|upload-file|oauth2-bearer))$`
)

/** The parts of the REST API that take no label: what is written there (a comment, a search) may quote one. */
const NO_LABEL_PATH = /\/(?:search|jql|comments?|worklogs?|remotelinks?|notify|properties|attachments|watchers|votes)(?:\/|$)/i

function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Whether an address can be one that writes the labels of a Jira ticket. What cannot be told (a variable, a glob, a `..`) can. */
function mayWriteTicket(address: string): boolean {
  const bare = decoded(address).replace(/[?#].*$/s, '')
  const path = bare.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
  if (path.includes('/..')) return true
  if (NO_LABEL_PATH.test(path) || /^\/(?:ex\/confluence|wiki)\//i.test(path)) return false
  return /\/rest\/|atlassian\.(?:net|com)|[$[{]|:\/\/$/i.test(bare)
}

/** The words of a `curl` call that are, or may be, an address. */
function addressesOf(args: readonly string[]): string[] {
  return args.flatMap((word, index) => {
    const previous = args[index - 1] ?? ''
    if (DATA_OPTION.test(previous) || OTHER_VALUE.test(previous)) return []
    const text = word.replace(/^--url=/, '')
    if (/^[-@{]/.test(text) || /[\s"]/.test(text)) return []
    return /^[a-z][a-z0-9+.-]*:\/\/|\/rest\/|atlassian\.(?:net|com)|\$/i.test(text) ? [text] : []
  })
}

/** Whether a `curl` call puts one of the labels on a Jira ticket. */
export function curlGivesNature(call: ClientCall): boolean {
  const { args, bodies } = call
  const data = args.flatMap((word, index) => (DATA_OPTION.test(args[index - 1] ?? '') ? [word] : (DATA_ATTACHED.exec(word)?.slice(1, 2) ?? [])))

  const unread: string[] = []
  const visible = (text: string): boolean => {
    const json = jsonOf(text)
    if (json) return jsonGives(json.value, isLabel)
    unread.push(text)
    return textGivesLabel(text)
  }
  // `--json` given twice is one body, with nothing between the two; words the tokeniser cut (a heredoc in a quoted `$(…)`) are one text
  const written = [...args, ...bodies].some(visible) || (data.length > 1 && visible(data.join(''))) || textGivesLabel(unread.join(' '))

  const substituted = call.open || args.some((word) => word.endsWith('$')) || data.includes('@') || DATA_OPTION.test(args[args.length - 1] ?? '')
  // a value the line does not give: a file, or a variable in the body, unless the body is JSON and the variable stands where it gives no label (`{"remove":"$L"}`)
  const unknown = (value: string): boolean => {
    if (/^[^{["\s]*@/.test(value)) return true
    if (!value.includes('$')) return false
    const json = jsonOf(value)
    return json === undefined ? !onlyRemoves(plain(value)) : jsonGives(json.value, (text) => text.includes('$'))
  }
  const elsewhere = data.some(unknown) || args.some((word) => UPLOAD_OR_CONFIG.test(word))
  const ownValue = args.some((word) => word.startsWith('--expand-')) && args.some(carriesLabel)
  if (!written && !ownValue && !(elsewhere && call.before) && !(substituted && call.anywhere)) return false

  const addresses = addressesOf(args)
  return addresses.length > 0 ? addresses.some(mayWriteTicket) : call.open || args.some((word) => CONFIG.test(word))
}

// ───────────────────────────────────────────────────────────────────────────
// `acli`
// ───────────────────────────────────────────────────────────────────────────

const ACLI_LABELS = /^(?:--labels?|-[A-Za-z]*l)$/
const ACLI_LABELS_ATTACHED = /^(?:--labels?=|-[A-Zabcdefghijkmnopqrstuvwxyz]*l=?)(.+)$/s
const ACLI_FILE = /^--from-(?:json|csv)(?:=|$)/

/** Whether an `acli jira workitem create|edit` call gives a ticket one of the labels. `--remove-labels` is another option, and a search or a comment another command. */
export function acliGivesNature(call: ClientCall): boolean {
  const { args } = call
  if (!args.includes('jira') || !args.includes('workitem') || !args.some((word) => /^(?:edit|create|create-bulk)$/.test(word))) return false
  let hidden = false
  for (const [index, word] of args.entries()) {
    if (ACLI_FILE.test(word)) {
      // a heredoc or a here-string of the call is what `/dev/stdin` or `-` reads
      if (call.before || call.bodies.some(carriesLabel) || (args[index + 1] === undefined && call.anywhere)) return true
      continue
    }
    const value = ACLI_LABELS.test(word) ? (args[index + 1] ?? '$') : ACLI_LABELS_ATTACHED.exec(word)?.[1]
    if (value === undefined) continue
    if (value.split(',').some((label) => isLabel(label.replace(/"/g, '')))) return true
    if (value.includes('$') || call.placeholders.some((placeholder) => value.includes(placeholder))) hidden = true
  }
  return hidden && call.anywhere
}

const LABEL_ANYWHERE = new RegExp(LABEL, 'i')

/** Whether a text names one of the labels at all: what the guard falls back on when the reading above fails. */
export const namesNatureLabel = (text: string): boolean => LABEL_ANYWHERE.test(plain(text))

/** Whether `--nature` is given a value that is the developer's to choose, or one the line does not say. */
export const isReservedNature = (value: string): boolean => /^(?:internal|bundled-pr)$/i.test(value.trim()) || value.includes('$')
