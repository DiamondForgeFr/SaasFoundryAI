import { chmodSync, renameSync, rmSync, writeFileSync } from 'fs'
import path from 'path'

import { execFileSync } from './bounded-child'
import { type NewSite, writesOf } from './jira-new-project'
import { addAccount, buildSandbox, CLASSIC, manifestOf, type Preset, type Run, runOnSite, type Sandbox, SETUP_CLASSIC, type SiteEvent } from './jira-site-stub'

export const NAME = 'Mon projet & co'
/** What the CLI sets after a person said yes on a terminal. */
export const YES = { SF_WORKFLOW_ROUTED: 'provision' }
const ARGS = ['provision', '--name', NAME, '--account', 'admin', '--json']
/** The checks before the first write: seven reads. */
const CHECKS = 7

export interface Report {
  provisionVersion: number
  outcome: string
  project: { id: string; key: string } | null
  statuses: { logical: string; id: string; category: string }[]
  removed: string | null
  left: string | null
  warnings: { name: string; detail: string; remediation: string }[]
}
export type Provisioned = Run & {
  report: Report
  /** The requests after the checks. */
  after: string[]
}

/** The sandbox of the site, with both accounts, a clock that `setClock` moves, and a curl that `refuseConnection` stops. */
export async function buildProvisionSandbox(): Promise<Sandbox> {
  const s = await buildSandbox()
  await addAccount(s, 'acme', CLASSIC)
  await addAccount(s, 'admin', SETUP_CLASSIC)
  const date = execFileSync('/usr/bin/which', ['date'], { encoding: 'utf8' }).trim()
  const files: Record<string, string[]> = {
    date: [`if [ "$*" = +%s ] && [ -f "${s.dir}/clock" ]; then echo $(( $("${date}" +%s) + $(cat "${s.dir}/clock") )); else exec "${date}" "$@"; fi`],
    curl: [
      'config="$(cat)"',
      `case "$config" in *'request = "POST"'*) [ ! -f "${s.dir}/no-connection" ] || exit "$(cat "${s.dir}/no-connection")" ;; esac`,
      `printf '%s\\n' "$config" | "${s.bin}/curl-of-the-site" "$@"`
    ]
  }
  renameSync(path.join(s.bin, 'curl'), path.join(s.bin, 'curl-of-the-site'))
  for (const [name, lines] of Object.entries(files)) {
    writeFileSync(path.join(s.bin, name), ['#!/bin/bash', ...lines, ''].join('\n'))
    chmodSync(path.join(s.bin, name), 0o755)
  }
  return s
}
/** Moves the clock of the computer by this many seconds from now on, as a laptop that slept does. */
export const setClock = (s: Sandbox, seconds: number): void => writeFileSync(path.join(s.dir, 'clock'), String(seconds))
export const refuseConnection = (s: Sandbox, exit: number): void => writeFileSync(path.join(s.dir, 'no-connection'), String(exit))
export const resetProvision = (s: Sandbox): void => {
  for (const name of ['clock', 'no-connection']) rmSync(path.join(s.dir, name), { force: true })
}

export const manifest = (preset: Preset = 'solo'): unknown => {
  const { workflow } = manifestOf(preset)
  return {
    workflow: { ...workflow, jira: undefined, statuses: workflow.statuses.map(({ name }) => ({ name, description: `What "${name}" is for` })) },
    skillsAccounts: { jira: 'acme' }
  }
}

/** One creation, as the CLI will start it. Whatever happens, no status of the site is touched and nothing is deleted for good. */
export async function provisionOn(s: Sandbox, site: NewSite, preset: Preset = 'solo', env: Record<string, string> = {}, args = ARGS): Promise<Provisioned> {
  const run = await runOnSite(s, site, manifest(preset), args, { ...YES, ...env })
  expect(site.world.harm).toEqual([])
  // The daily account only signs in: nothing is written, read or removed with it
  expect(run.signed.slice(CHECKS).filter((request) => !request.startsWith('setup '))).toEqual([])
  expect(writesOf(site).filter((request) => request.startsWith('POST project')).length).toBeLessThanOrEqual(1)
  expect(run.requests.filter((request) => request.startsWith('DELETE /rest/api/3/project/')).length).toBeLessThanOrEqual(1)
  const report = args.includes('--json') && run.stdout !== '' ? (JSON.parse(run.stdout) as Report) : ({} as Report)
  return { ...run, report, after: run.requests.slice(CHECKS) }
}

export type Moment = (request: string, site: NewSite) => SiteEvent | void
/** Calls this at the nth request that starts so, after the ones that came before it. */
export function at(site: NewSite, start: string, then: Moment, nth = 1): NewSite {
  const before = site.before
  let seen = 0
  site.before = (call, current, request) => {
    const earlier = before?.(call, current, request)
    if (!request.startsWith(start) || ++seen !== nth) return earlier
    return then(request, site) ?? earlier
  }
  return site
}
