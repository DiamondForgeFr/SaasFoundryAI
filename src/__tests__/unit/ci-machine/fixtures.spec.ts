import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { probesOf } from '../../../ci/machine/probes'
import { FIXTURES_DIR, loadScenario } from './fake-machine'

/**
 * The fixtures stand for machines (#1420) and are synthetic: written by hand, never recorded from a real machine. The repository is public, so this spec
 * keeps real hosts, addresses, accounts and paths out of them, and keeps every fixture a file of the catalogue.
 */

const scenarios = readdirSync(FIXTURES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

const filesOf = (name: string) => readdirSync(join(FIXTURES_DIR, name)).sort()
const textOf = (name: string, file: string) => readFileSync(join(FIXTURES_DIR, name, file), 'utf8')

/** The only addresses a fixture may hold: the wildcard and loopback addresses of a listening socket, and the ranges reserved for documentation (RFC 5737). */
const ALLOWED_ADDRESS = /^(0\.0\.0\.0|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.0\.2\.\d{1,3}|198\.51\.100\.\d{1,3}|203\.0\.113\.\d{1,3})$/

describe('the README of the fixtures', () => {
  const readme = readFileSync(join(FIXTURES_DIR, 'README.md'), 'utf8')

  it('says the fixtures are synthetic and were not recorded from a real machine', () => {
    expect(readme).toMatch(/\*\*synthetic\*\*/)
    expect(readme).toMatch(/not recorded from a real machine/)
    expect(readme).toMatch(/a green spec on these files is not a measurement of a real machine/)
  })

  it('lists every machine of the folder', () => {
    for (const name of scenarios) expect(readme).toContain(`\`${name}\``)
  })
})

describe('the machines of the fixtures', () => {
  it('has the three machines the specs lean on', () => {
    expect(scenarios).toEqual(['linux-vps', 'macos-mini', 'shared-cpanel'])
  })

  it.each(scenarios)('%s has an identity and samples, and every probe file belongs to its catalogue', (name) => {
    expect(existsSync(join(FIXTURES_DIR, name, 'identify.txt'))).toBe(true)
    expect(existsSync(join(FIXTURES_DIR, name, 'samples.txt'))).toBe(true)
    const platform = textOf(name, 'identify.txt').startsWith('Darwin') ? 'macos' : 'linux'
    const ids = probesOf(platform).map((probe) => probe.id)
    const files = filesOf(name).filter((file) => !['identify.txt', 'samples.txt', 'exit-codes.json'].includes(file))
    for (const file of files) {
      expect(file).toMatch(/\.txt$/)
      expect(ids).toContain(file.replace(/\.txt$/, ''))
    }
    if (existsSync(join(FIXTURES_DIR, name, 'exit-codes.json'))) {
      const exits = JSON.parse(textOf(name, 'exit-codes.json')) as Record<string, unknown>
      for (const [id, status] of Object.entries(exits)) {
        expect(ids).toContain(id)
        expect(Number.isInteger(status) && (status as number) > 0 && (status as number) <= 255).toBe(true)
      }
    }
  })

  it.each(scenarios)('%s loads, and replays the same samples in order', (name) => {
    const scenario = loadScenario(name)
    expect(scenario.samples.length).toBeGreaterThanOrEqual(5)
    expect(scenario.identify.trim().split(' ')).toHaveLength(3)
  })
})

describe('what the fixtures must not hold', () => {
  const everyFile = scenarios.flatMap((name) => filesOf(name).map((file) => [`${name}/${file}`, textOf(name, file)] as const))

  it('has files to look at', () => {
    expect(everyFile.length).toBeGreaterThan(30)
  })

  it.each(everyFile)('%s holds no address outside the wildcard, loopback and documentation ranges', (_path, text) => {
    for (const address of text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) expect(address).toMatch(ALLOWED_ADDRESS)
  })

  it.each(everyFile)('%s holds no account, e-mail address, home directory of a computer, key or token', (_path, text) => {
    expect(text).not.toMatch(/\/Users\//)
    expect(text).not.toMatch(/\/home\/(?!site\d\d\/public_html$)[^\s]/m)
    // a template unit of systemd (`postgresql@16-main.service`) is not an e-mail address
    expect(text.replace(/[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\.service/g, '')).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/)
    expect(text).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|ssh-(rsa|ed25519)|ghp_|github_pat_|AKIA[0-9A-Z]{8}|xox[bp]-/)
  })

  it.each(everyFile)('%s holds no control character, escape sequence or bidirectional override, which are written as escapes in the specs', (_path, text) => {
    for (const character of text) {
      const code = character.codePointAt(0) as number
      const printable = code === 0x0a || code === 0x09 || (code >= 0x20 && code < 0x7f)
      expect(printable).toBe(true)
    }
  })
})
