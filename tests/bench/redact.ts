import { redactText } from '../docker/lifecycle/redaction'

/**
 * A transcript is searched for token shapes and redacted BEFORE anything is written (#934). The environment's own secrets are
 * masked by value (`redactText`); the shapes below catch what the model may have read or printed from somewhere else: a token
 * in a file it found, a header it echoed. A transcript that still matches a shape after the redaction is not written at all.
 */

export const TOKEN_SHAPES: { name: string; pattern: RegExp }[] = [
  { name: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { name: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai-key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g },
  { name: 'slack-token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'aws-key-id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'google-key', pattern: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { name: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{30,}/g },
  { name: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { name: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g }
]

export interface TranscriptFinding {
  shape: string
  count: number
}

export interface RedactedTranscript {
  text: string
  /** The token shapes the RAW transcript held, with their counts. A non-empty list is worth reading. */
  findings: TranscriptFinding[]
  /** False when a shape survived the redaction: the transcript must not be written. */
  clean: boolean
}

const count = (value: string, pattern: RegExp): number => (value.match(new RegExp(pattern.source, pattern.flags)) ?? []).length

/** Masks the environment's secrets by value, then every token shape, line by line. */
export function redactTranscript(raw: string, secrets: readonly string[]): RedactedTranscript {
  const findings: TranscriptFinding[] = []
  for (const { name, pattern } of TOKEN_SHAPES) {
    const found = count(raw, pattern)
    if (found > 0) findings.push({ shape: name, count: found })
  }
  const text = raw
    .split('\n')
    .map((line) => {
      let redacted = redactText(line, secrets)
      for (const { name, pattern } of TOKEN_SHAPES) redacted = redacted.replace(new RegExp(pattern.source, pattern.flags), `[REDACTED:${name}]`)
      return redacted
    })
    .join('\n')
  const clean = TOKEN_SHAPES.every(({ pattern }) => count(text, pattern) === 0)
  return { text, findings, clean }
}
