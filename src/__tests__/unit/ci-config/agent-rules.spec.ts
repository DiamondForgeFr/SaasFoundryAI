import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { CI_RULES_END, CI_RULES_START, ciRulesBlockOf, renderCiRulesBlock, withCiRulesBlock, type CiRulesVariant } from '../../../ci/agent-rules'
import { readCiPlacement } from '../../../ci/placement'
import { resolvePrReadyGate } from '../../../ci/pr-ready-gate'

// #1418 (FR-CIP-004) — the AI testing status names the check the placement gives. The block between the markers is what this module renders;
// the words a refusal prints (`workflow-cli.sh local-ci-gate`) are the shell gate's, and the gate's own reader decides which block applies.

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const TEMPLATES = {
  solo: 'scaffolds/skills-templates/workflow/statuses-solo/3-ai-testing.md',
  team: 'scaffolds/skills-templates/workflow/statuses/4-ai-testing.md'
} as const

const shipped = (variant: CiRulesVariant): string => ciRulesBlockOf(readFileSync(path.join(REPO_ROOT, TEMPLATES[variant]), 'utf8'))!
const flat = (text: string): string => text.replace(/\s+/g, ' ')
const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', trusted: true, ...extra })
const onMachine = (extra: Record<string, unknown> = {}, placement: Record<string, unknown> = {}) => ({
  ci: { resources: { github: {}, local: {}, machines: [machine(extra)] }, placement: { prReady: 'mac-mini', ...placement } }
})
/** A self-hosted runner is a Linux machine (#1423): a Mac or a Windows machine recorded as one takes no work, so the runner of these tests is not one. */
const onRunner = () => ({
  ci: { resources: { github: {}, local: {}, machines: [{ label: 'build-box', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] }, placement: { prReady: 'build-box' } }
})

describe('the placement block of the AI testing status (#1418)', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-agent-rules-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const render = (manifest: unknown, variant: CiRulesVariant = 'solo'): string => {
    const reading = readCiPlacement(manifest)
    return renderCiRulesBlock({ gate: resolvePrReadyGate(root, manifest, reading), agentTests: reading.placement.agentTests, variant }, shipped(variant))
  }

  describe('a check placed on this computer, or nowhere recorded, reads what the template ships', () => {
    it.each([['solo' as const], ['team' as const]])('byte for byte in the %s document, for a project that records nothing', (variant) => {
      expect(render({}, variant)).toBe(shipped(variant))
    })

    it.each([['solo' as const], ['team' as const]])('and for a check placed on local in the %s document', (variant) => {
      expect(render({ ci: { placement: { prReady: 'local' } } }, variant)).toBe(shipped(variant))
    })

    it('says in the default text where the check runs and which key places it, with the commands the local pipeline needs', () => {
      const text = flat(shipped('solo'))
      expect(text).toContain('the check is placed on this computer: `ci.placement.prReady`')
      expect(text).toContain('`molten ci run <branch>`')
      expect(text).toContain('`workflow-cli.sh ai-status <ticket> "Local CI" success')
    })

    it.each([['solo' as const], ['team' as const]])('sends every full run of a delegated agent through the queue, whatever is placed, in the step before the block (%s)', (variant) => {
      const template = flat(readFileSync(path.join(REPO_ROOT, TEMPLATES[variant]), 'utf8'))
      const before = template.slice(0, template.indexOf(CI_RULES_START))
      expect(before).toContain('Each full run, the heavy validation of step 6 included, goes through `sf ci queue run --ticket <n> --` (the guard refuses the bare form to a delegated agent)')
    })
  })

  describe('a check placed on GitHub tells the agent to wait for the forge, not to run the local pipeline (AC-1)', () => {
    const github = { ci: { placement: { prReady: 'github' } } }

    it('names the wait, the command that starts a run that counts, and the gate that reads it', () => {
      const text = flat(render(github))
      expect(text).toContain('6. **Wait for the pull-request-ready check on GitHub** before marking the PR ready')
      expect(text).toContain('`ci.placement.prReady`: `github`')
      expect(text).toContain('`gh workflow run <workflow> --ref <branch>`')
      expect(text).toContain('`workflow-cli.sh local-ci-gate <ticket>`')
      expect(text).toContain('7. **Make the required checks green** on the exact pushed commit')
    })

    it('tells the agent to run no local pipeline for it, and says no status is published', () => {
      const text = flat(render(github))
      expect(text).toContain('run no local pipeline for it (`molten ci run`, `npm run test:pre-push`) and publish no status')
      // nothing of the local pipeline is left as an instruction
      expect(text).not.toContain('molten ci run <branch>')
      expect(text).not.toContain('molten ci status')
      expect(text).not.toContain('workflow.localCi.requiredStatuses')
      expect(text).not.toContain('ai-status <ticket> "Local CI"')
    })

    it('says a run of a draft does not count', () => {
      expect(flat(render(github))).toContain('The `pull_request` run of a draft defers the validation and does not count')
    })

    it('carries the facts of the placement: forks, the state issue, the placement that cannot be read', () => {
      const text = flat(render(github))
      expect(text).toContain('A pull request from a fork always runs on GitHub-hosted runners, whatever is placed.')
      expect(text).toContain(
        'The gate refuses while `sf ci placement` reports a `state` issue about the check, and when the placement cannot be read unless `.saasfoundry.json` puts the check on this computer.'
      )
      expect(text).toContain('an escape hatch for the gate is theirs to apply (escape-hatches.md)')
    })

    it('follows the Solo document in what refuses a head, and the Team document in the move to Human Testing', () => {
      expect(flat(render(github, 'solo'))).toContain('`create-pr` (without `--draft`) and `ready-pr` refuse a head whose checks are not green')
      expect(flat(render(github, 'solo'))).toContain('before marking the PR ready')
      expect(flat(render(github, 'team'))).toContain('`create-pr` (without `--draft`), `ready-pr` and the move to **Human Testing** refuse a head whose checks are not green')
      expect(flat(render(github, 'team'))).toContain('before Human Testing')
    })

    it('keeps the numbers of the steps the document counts by, 6 then 7, and nothing else', () => {
      expect([...render(github).matchAll(/^(\d+)\. /gm)].map((match) => match[1])).toEqual(['6', '7'])
    })

    it('is not longer than the default it replaces, so the document does not grow with the placement', () => {
      expect(render(github).length).toBeLessThanOrEqual(shipped('solo').length)
    })

    it('wraps like Prettier does at the printWidth of the project (200), a code span never split across two lines', () => {
      for (const line of render(github).split('\n')) {
        expect(line.length).toBeLessThanOrEqual(200)
        expect((line.match(/`/g) ?? []).length % 2).toBe(0)
      }
    })

    it('says for a machine registered as a runner that the forge starts it, and names the machine', () => {
      const text = flat(render(onRunner()))
      expect(text).toContain('6. **Wait for the pull-request-ready check on `build-box`** before marking the PR ready')
      expect(text).toContain('`build-box`, a self-hosted runner of the repository, where GitHub starts it (`ci.placement.prReady`: `build-box`')
      expect(text).toContain('run no local pipeline for it')
    })
  })

  describe('a check placed on a machine an executor drives keeps the local statuses and says where they must have run', () => {
    it('leads the default steps with the machine, the key and the word that proves it', () => {
      const text = render(onMachine())
      const lead = text.split('\n\n')[0]
      expect(flat(lead)).toBe(
        '**Placement** (`sf ci placement`): the pull-request-ready check is placed on `mac-mini`, a machine an executor drives (`ci.placement.prReady`): only a status that ran there counts (`ran on mac-mini`), so publish none from this computer.'
      )
      expect(text.endsWith(shipped('solo'))).toBe(true)
    })

    it('does the same for a machine whose via is executor, in either document', () => {
      expect(render(onMachine({ via: 'executor' }), 'team').endsWith(shipped('team'))).toBe(true)
    })
  })

  describe('the agent tests while coding', () => {
    it('lead the default steps when they are not on this computer, with the key that says so', () => {
      const text = render({ ci: { placement: { agentTests: 'github' } } })
      expect(flat(text.split('\n\n')[0])).toBe(
        '**Placement** (`sf ci placement`): the pull-request-ready check is placed on this computer (`ci.placement.prReady`); your tests while coding are placed on GitHub (`ci.placement.agentTests`).'
      )
      expect(text.endsWith(shipped('solo'))).toBe(true)
    })

    it('are named in the steps of a check placed on GitHub too', () => {
      expect(flat(render({ ci: { placement: { prReady: 'github', agentTests: 'github' } } }))).toContain('Note that your tests while coding are placed on GitHub (`ci.placement.agentTests`).')
    })

    it('are not named when they are where they were before the placement existed', () => {
      expect(flat(render({ ci: { placement: { prReady: 'github', agentTests: 'local' } } }))).not.toContain('ci.placement.agentTests')
    })
  })

  describe('a placement that does not hold', () => {
    it('refuses in the words of the gate: run no pipeline in its place, name the issue, and the state issue is where the placement is authoritative', () => {
      // a machine that is not trusted cannot take a check that needs secrets: the reader reports a `state` issue and the gate refuses
      const manifest = { ...onMachine({ trusted: false }), ci: { ...onMachine({ trusted: false }).ci, needs: { prReady: { secrets: true } } } }
      const text = flat(render(manifest))
      expect(text).toContain('6. **The pull-request-ready check cannot be placed.**')
      expect(text).toContain('`ci.placement` is authoritative only while `sf ci placement` reports no `state` issue')
      expect(text).toContain('run no pipeline in its place, name the issue to the developer, who runs `sf ci policy set fixed <resource>`')
      expect(text).toContain('7. **Resume the validation** once `sf ci placement` reports no `state` issue')
      expect(text).not.toContain('molten ci run <branch>')
    })

    it('says a placement that cannot be used is checked on this computer, without copying what the manifest holds', () => {
      const text = flat(render({ ci: { placement: { prReady: 'nowhere\u202e <injected>' } } }))
      expect(text).toContain('the recorded placement of the pull-request-ready check cannot be used (`sf ci placement` says why), so it is checked on this computer')
      expect(text).not.toContain('nowhere')
      expect(text).not.toContain('injected')
      expect(text.endsWith(flat(shipped('solo')))).toBe(true)
    })
  })

  describe('the markers', () => {
    it('are in both templates, once each, with the block between them', () => {
      for (const variant of ['solo', 'team'] as const) {
        const template = readFileSync(path.join(REPO_ROOT, TEMPLATES[variant]), 'utf8')
        expect(template.split(CI_RULES_START)).toHaveLength(2)
        expect(template.split(CI_RULES_END)).toHaveLength(2)
        expect(shipped(variant)).toMatch(/^6\. \*\*Run the heavy local validation\*\*/)
        expect(shipped(variant)).toMatch(/\(escape-hatches\.md\)\.$/)
      }
    })

    it('are the only thing rewritten: what stands outside them is kept, byte for byte, and a blank line separates each marker from the block', () => {
      const content = `before\n\n${CI_RULES_START}\n\nold\n\n${CI_RULES_END}\n\nafter\n`
      expect(withCiRulesBlock(content, 'new\ntext')).toBe(`before\n\n${CI_RULES_START}\n\nnew\ntext\n\n${CI_RULES_END}\n\nafter\n`)
      expect(ciRulesBlockOf(withCiRulesBlock(content, 'new\ntext')!)).toBe('new\ntext')
    })

    it('read a block whose markers touch it, and write it back with the blank lines (an HTML comment glued to a list item makes Prettier take the list apart)', () => {
      const glued = `${CI_RULES_START}\nold\n${CI_RULES_END}\n`
      expect(ciRulesBlockOf(glued)).toBe('old')
      expect(withCiRulesBlock(glued, 'new')).toBe(`${CI_RULES_START}\n\nnew\n\n${CI_RULES_END}\n`)
    })

    it('stand, in the templates, between blank lines, so that Prettier keeps the list items and their indentation', () => {
      for (const variant of ['solo', 'team'] as const) {
        const template = readFileSync(path.join(REPO_ROOT, TEMPLATES[variant]), 'utf8')
        expect(template).toContain(`\n\n${CI_RULES_START}\n\n6. `)
        expect(template).toContain(`\n\n${CI_RULES_END}\n\n8. `)
      }
    })

    it('leave a document that has none, or has them out of order, as it is', () => {
      expect(withCiRulesBlock('no markers\n', 'x')).toBeUndefined()
      expect(withCiRulesBlock(`${CI_RULES_END}\n${CI_RULES_START}\n`, 'x')).toBeUndefined()
      expect(ciRulesBlockOf('no markers\n')).toBeUndefined()
    })
  })
})
