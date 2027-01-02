/**
 * Removes credentials from what is written to the logs. A copy is returned: the input is never modified.
 */

const REDACTED = '***REDACTED***'

// A name is sensitive when it contains one of these, whatever its case and separators (`api_key`, `X-API-Key`).
const SENSITIVE_NAMES = ['password', 'passwd', 'token', 'secret', 'apikey', 'authorization', 'creditcard']

const MAX_DEPTH = 10

const isSensitiveName = (name: string): boolean => {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return SENSITIVE_NAMES.some((sensitive) => normalized.includes(sensitive))
}

const decodeName = (name: string): string => {
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

// A JSON parse error quotes its input: `Unexpected token 'x', ..."<input>"... is not valid JSON`.
// Two linear searches rather than one pattern: on a long string of quotes, a pattern backtracks for seconds.
const redactQuotedInput = (text: string): string => {
  const end = text.lastIndexOf(' is not valid JSON')
  const start = end < 0 ? -1 : text.slice(0, end).search(/Unexpected token|"/)

  return start < 0 ? text : `${text.slice(0, start)}${REDACTED}${text.slice(end)}`
}

// Free text (error message, stack, URL): the value of a sensitive query parameter, and the input a JSON parse error quotes.
export const redactText = (text: string): string => {
  const parts = redactQuotedInput(text).split(/([?&#\s])/)
  let hiding = false

  // Odd indexes are the separators. A `?` belongs to the value being hidden, the other separators end it.
  return parts
    .map((part, index) => {
      if (index % 2 === 1 && part !== '?') hiding = false
      if (hiding) return ''

      const equals = part.indexOf('=')
      if (equals < 0 || !['?', '&'].includes(parts[index - 1]) || !isSensitiveName(decodeName(part.slice(0, equals)))) return part

      hiding = true
      return `${part.slice(0, equals + 1)}${REDACTED}`
    })
    .join('')
}

const redactValue = (value: unknown, ancestors: Set<object>): unknown => {
  if (typeof value === 'string') return redactText(value)
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object' || value === null) return value
  if (ArrayBuffer.isView(value)) return '[Binary]'
  if (ancestors.has(value)) return '[Circular]'
  if (ancestors.size >= MAX_DEPTH) return '[Truncated]'

  ancestors.add(value)
  const { toJSON } = value as { toJSON?: () => unknown }
  let copy: unknown
  if (typeof toJSON === 'function') copy = redactValue(toJSON.call(value), ancestors)
  else if (Array.isArray(value)) copy = value.map((item) => redactValue(item, ancestors))
  else copy = Object.fromEntries(Object.entries(value).map(([name, item]) => [name, isSensitiveName(name) ? REDACTED : redactValue(item, ancestors)]))
  ancestors.delete(value)

  return copy
}

// Never throws: logging a failed request must not turn its error into another one.
export const redact = (value: unknown): unknown => {
  try {
    return redactValue(value, new Set())
  } catch {
    return '[Unloggable]'
  }
}
