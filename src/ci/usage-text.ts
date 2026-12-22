/**
 * The words of `sf ci report` about what other people wrote: a job name comes from a workflow file that anyone who can open a pull request
 * can edit, a site label and a commitment from a journal a program wrote. None of them reaches a terminal as it came (the same rule as
 * `plainText` of `src/lines/render.ts`, with the characters that rule leaves in).
 */

/**
 * A character that a terminal acts on, or that changes what a reader sees, rather than shows: the C0 and C1 controls and DEL, the soft hyphen, the
 * Arabic letter mark, the zero-width and directional marks (U+200B to U+200F), the line and paragraph separators and the embeddings and overrides
 * (U+2028 to U+202E), the word joiner and the isolates (U+2060 to U+2069), the byte order mark, the tag characters, and a lone surrogate. Written as
 * code points, so that this file holds none of them.
 */
const isUnsafe = (code: number): boolean =>
  code <= 0x1f ||
  (code >= 0x7f && code <= 0x9f) ||
  code === 0xad ||
  code === 0x61c ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x2028 && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x2069) ||
  code === 0xfeff ||
  (code >= 0xd800 && code <= 0xdfff) ||
  (code >= 0xe0000 && code <= 0xe007f)

/**
 * A name as it is printed: every character a terminal would act on, rather than show, replaced by `?` (so that it is plain that something was
 * there), and cut to `max` characters with `...` so that a pasted blob does not flood the output.
 */
export function printable(text: string, max = 80): string {
  const chars = Array.from(text, (char) => (isUnsafe(char.codePointAt(0) ?? 0) ? '?' : char))
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 3)).join('')}...` : chars.join('')
}

/** `1 job`, `2 jobs`; `many` is the plural of a noun that does not take an `s` (`1 breach`, `2 breaches`). */
export const plural = (n: number, noun: string, many = `${noun}s`): string => `${n} ${n === 1 ? noun : many}`

/** Seconds as a person reads them: `45 s`, `12 min`, `14 h`, `14 h 12 min`. A job is timed to the second, a month of them to the minute. */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}
