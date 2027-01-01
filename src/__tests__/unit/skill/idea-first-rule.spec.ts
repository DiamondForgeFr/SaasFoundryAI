import { readFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from '../../helpers/bounded-child'
import { GENERATED_INSTRUCTIONS, IDEA_FIRST_INSTRUCTIONS } from '../../../harness/agent-instructions'

// FR-SPIKE-005 (#1532): an idea opens a spike first. The rule is said once, in the generated instructions; the workflow skill says how it
// is done, the SRS skill what it refuses. An agent only follows the text, so what is checked here is that every copy says the same thing.
const ROOT = path.resolve(__dirname, '../../../..')
const flat = (text: string) => text.replace(/\s+/g, ' ')
const read = (file: string) => flat(readFileSync(path.join(ROOT, file), 'utf8'))
const HOST_TOOL = /Claude|Codex|Kimi|PreToolUse|UserPromptSubmit|\.claude\/|AskUserQuestion/i

const WORKFLOW = ['scaffolds/skills-templates/workflow', '.claude/skills/sf-workflow', '.agents/skills/sf-workflow']
const SRS = ['scaffolds/skills-templates/sf-srs', '.claude/skills/sf-srs', '.agents/skills/sf-srs']

describe('an idea opens a spike first (#1532)', () => {
  it('is in the generated instructions, for every host', () => {
    expect(GENERATED_INSTRUCTIONS).toContain(IDEA_FIRST_INSTRUCTIONS.trimEnd())
    const rule = flat(IDEA_FIRST_INSTRUCTIONS)
    for (const part of [
      'a feature, a process change, a module',
      'even when it is worded as a request',
      'search the spikes: offer to revive a match, else open a spike, and record the brainstorm there',
      'Never draft an SRS for an idea that has no spike or drafting ticket'
    ]) {
      expect(rule).toContain(part)
    }
    expect(rule).not.toMatch(HOST_TOOL)
  })

  it('says what is not an idea: a bug, upkeep, a question, a detail of the ticket in hand', () => {
    const rule = flat(IDEA_FIRST_INSTRUCTIONS)
    expect(rule).toContain('Not an idea: a bug, or upkeep that changes no behaviour, gets its ticket directly; a question gets an answer; a detail of the ticket in hand stays on it')
    expect(rule).toContain('When you cannot tell, ask')
  })

  it("is in this repository's own instructions", () => {
    expect(read('AGENTS.md')).toContain(flat(IDEA_FIRST_INSTRUCTIONS).trim())
  })

  it('keeps a spike out of the hands of a delivery agent', () => {
    expect(flat(GENERATED_INSTRUCTIONS)).toContain('handed to its own agent (a spike stays in the session)')
  })

  it.each(WORKFLOW)('leads from the workflow skill to the steps: %s', (skill) => {
    expect(read(`${skill}/SKILL.md`)).toContain('An idea comes up (it opens a spike before any draft, plan or code)')
    const steps = read(`${skill}/reference/spikes.md`)
    expect(steps).toContain('comes here before any draft, plan or code; a bug gets its ticket directly')
    expect(steps.indexOf('spike search <words>')).toBeLessThan(steps.indexOf('create-ticket spike "<title>"'))
    expect(steps).toContain('A match: offer to resume it, or to revive a decided one')
    // No spike type, or a tool that has none: the developer chooses
    expect(steps).toContain('ask: set it up, or go on without a spike. Never put another ticket in its place, nor add the type yourself')
    expect(steps).not.toMatch(HOST_TOOL)
  })

  it.each(SRS)('has the SRS skill refuse to draft a new feature that has no ticket: %s', (skill) => {
    const text = read(`${skill}/SKILL.md`)
    expect(text).toContain('Refuse to draft a new feature that has no ticket.** Ask for the number of its spike or drafting ticket; when there is none, open a spike first')
    expect(text).toContain('Exempt: a page to change, a version of a feature of the SRS, and pages drafted from existing code, notes or an intake record')
    // No other entry leads a new feature around it
    expect(text).not.toContain('use the conversational hook below')
    expect(text).not.toContain('reads like a new requirement')
  })

  it.each(SRS)('has the signals of a new need or feature send an idea to a spike, not to a patch: %s', (skill) => {
    const rules = JSON.parse(execFileSync('/bin/bash', [path.join(ROOT, skill, 'scripts/detect-eval-signals.sh'), '--rules'], { encoding: 'utf8' })) as {
      signals: Array<{ id: string; note?: string }>
    }
    for (const id of ['ur', 'fr']) {
      expect(rules.signals.find((signal) => signal.id === id)?.note).toContain('is an idea: propose no patch, open a spike first')
    }
  })
})
