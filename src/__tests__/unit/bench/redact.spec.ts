import { redactTranscript, TOKEN_SHAPES } from '../../../../tests/bench/redact'

// #934 — a transcript is searched for token shapes and redacted before anything is written.

const SAMPLES: Record<string, string> = {
  'github-token': `ghp_${'a1B2c3D4e5'.repeat(4)}`,
  'anthropic-key': `sk-ant-api03-${'Zy9Xw8Vu7T'.repeat(3)}`,
  'openai-key': `sk-proj-${'q1w2e3r4t5'.repeat(4)}`,
  'slack-token': 'xoxb-1234567890-abcdefghij',
  'aws-key-id': 'AKIAIOSFODNN7EXAMPLE',
  'google-key': `AIza${'S8d7f6g5h4'.repeat(3)}x`,
  'npm-token': `npm_${'k1L2m3N4o5'.repeat(4)}`,
  'private-key': '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
  'bearer-token': 'Bearer abcdefghijklmnopqrstuvwxyz012345',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk'
}

describe('redacting a transcript', () => {
  it.each(Object.entries(SAMPLES))('masks a %s wherever it is, and reports that the raw transcript held one', (shape, sample) => {
    const raw = `{"type":"assistant","text":"found ${sample.replace(/\n/g, ' ')} in a file"}`
    const redacted = redactTranscript(raw, [])
    expect(redacted.text).not.toContain(sample.replace(/\n/g, ' ').slice(8, 30))
    // The lifecycle redactor of the repository already masks a JWT its own way, before the shapes below see it.
    expect(redacted.text).toContain(shape === 'jwt' ? '<redacted-jwt>' : `[REDACTED:${shape}]`)
    expect(redacted.findings.map((finding) => finding.shape)).toContain(shape)
    expect(redacted.clean).toBe(true)
  })

  it('has a sample for every shape it looks for', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(TOKEN_SHAPES.map((shape) => shape.name).sort())
  })

  it('masks the secrets of the environment by value, and counts every occurrence of a shape', () => {
    const raw = `line with hunter2-secret\n${SAMPLES['github-token']} and ${SAMPLES['github-token']}`
    const redacted = redactTranscript(raw, ['hunter2-secret'])
    expect(redacted.text).not.toContain('hunter2-secret')
    expect(redacted.findings).toEqual([{ shape: 'github-token', count: 2 }])
  })

  it('leaves an ordinary transcript untouched and reports no finding', () => {
    const raw = '{"type":"system","subtype":"init","model":"claude-sonnet-5-6"}\nsrc/commands/new.summary.ts changed'
    const redacted = redactTranscript(raw, [])
    expect(redacted).toEqual({ text: raw, findings: [], clean: true })
  })
})
