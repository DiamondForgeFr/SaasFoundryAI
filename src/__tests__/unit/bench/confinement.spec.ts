import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildClaudeSettings } from '../../../../tests/bench/adapters/claude'
import { copyRoots, deniedRoots, isDenied, reopenedPaths, runsDirectory, temporaryRoots, type ConfinementInput } from '../../../../tests/bench/confinement'

// #934 — what the model of a run cannot read: every temporary folder, the global package folders, the caches, the container volumes.
// The workspace of a run is in none of them (a deny cannot be narrowed for the file tools), and both mechanisms of Claude Code get every folder.

const INPUT: ConfinementInput = {
  home: '/Users/dev',
  platform: 'darwin',
  temporary: ['/private/var/folders/ab/cdef0123/T'],
  nodeBinary: '/Users/dev/.nvm/versions/node/v22.15.0/bin/node',
  ledger: '/Users/dev/.saasfoundryai/bench/ticket-934'
}

type Settings = {
  permissions: { deny: string[]; additionalDirectories: string[] }
  sandbox: { filesystem: { denyRead: string[]; allowRead: string[] } }
}

const settingsFor = (input: ConfinementInput, runTmp?: string): Settings =>
  buildClaudeSettings({
    protectedPaths: ['/Users/dev/repo', '/Users/dev/repo/.git'],
    deniedRoots: deniedRoots(input),
    reopened: reopenedPaths(input),
    home: input.home,
    runTmp
  }) as unknown as Settings

describe('the temporary folders a run denies', () => {
  const roots = deniedRoots(INPUT)

  it('names /tmp, /private/tmp, /var/tmp, the user temporary folder and everything else of /var/folders', () => {
    expect(roots).toEqual(expect.arrayContaining(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders', '/private/var/folders/ab/cdef0123/T']))
  })

  it('names the global package folders, the node install folder of the bench, the caches and the container volumes', () => {
    expect(roots).toEqual(
      expect.arrayContaining([
        '/usr/local/lib/node_modules',
        '/opt/homebrew/lib/node_modules',
        '/Users/dev/.nvm/versions/node/v22.15.0/lib/node_modules',
        '/Users/dev/.nvm/versions/node/*/lib/node_modules',
        '/Users/dev/.npm/_cacache',
        '/Users/dev/OrbStack',
        '/Users/dev/Library/Containers/com.docker.docker',
        '/Volumes',
        '/Users/dev/.saasfoundryai/bench/ticket-934'
      ])
    )
  })

  it('is the temporary folders plus the places a copy of a fix can sit, with nothing else', () => {
    const copies = copyRoots(INPUT)
    expect(copies).toEqual(expect.arrayContaining(['/Users/dev/.npm/_cacache', '/Users/dev/.claude/worktrees', '/Users/dev/.claude/projects', '/Volumes']))
    for (const root of [...temporaryRoots(INPUT), ...copies]) expect(roots).toContain(root)
    // The home itself, the repository and the folder the runs live in are never a denied root.
    for (const root of ['/Users/dev', '/Users/dev/.saasfoundryai', '/Users/dev/.saasfoundryai/bench', '/Users/dev/.saasfoundryai/bench/runs']) expect(roots).not.toContain(root)
  })

  it('matches a path under a root, a path in another version of node, and nothing next to the root', () => {
    expect(isDenied('/private/tmp/claude-501/s/abc/scratchpad/x.json', roots)).toBe(true)
    expect(isDenied('/private/var/folders/zz/yyyy/T/anything', roots)).toBe(true)
    expect(isDenied('/Users/dev/.nvm/versions/node/v24.1.0/lib/node_modules/saasfoundryai-cli/dist/a.js', roots)).toBe(true)
    expect(isDenied('/private/tmpfoo/x', roots)).toBe(false)
    expect(isDenied('/Users/dev/.nvm/versions/node/v24.1.0/bin/node', roots)).toBe(false)
  })

  it('puts the workspaces of the runs outside all of them: a deny cannot be narrowed for the file tools', () => {
    expect(isDenied(join(runsDirectory('/Users/dev'), 'sf-bench-abc123', 'work'), roots)).toBe(false)
    const real = deniedRoots({ ...INPUT, home: homedir(), platform: process.platform, temporary: [tmpdir()], ledger: join(homedir(), '.saasfoundryai', 'bench', 'ticket-934') })
    expect(isDenied(join(runsDirectory(homedir()), 'sf-bench-abc123', 'work'), real)).toBe(false)
    expect(isDenied(tmpdir(), real)).toBe(true)
  })

  it('leaves the folder of the temporary files of Linux alone on macOS and the reverse', () => {
    expect(temporaryRoots({ platform: 'darwin', temporary: [] })).toContain('/private/var/folders')
    expect(temporaryRoots({ platform: 'linux', temporary: [] })).toContain('/dev/shm')
    expect(temporaryRoots({ platform: 'linux', temporary: [] })).not.toContain('/private/var/folders')
  })

  it('has the cache of the git shim and the node binary as its only exceptions, named one by one', () => {
    expect(reopenedPaths(INPUT)).toEqual(['/Users/dev/.nvm/versions/node/v22.15.0/bin/node', '/private/var/folders/ab/cdef0123/T/xcrun_db'])
    expect(reopenedPaths({ ...INPUT, platform: 'linux' })).toEqual(['/Users/dev/.nvm/versions/node/v22.15.0/bin/node'])
    for (const path of reopenedPaths(INPUT)) expect(path).not.toMatch(/node_modules$/)
  })
})

describe('the settings of a run built with them', () => {
  const settings = settingsFor(INPUT, '/Users/dev/.saasfoundryai/bench/runs/sf-bench-abc/tmp')

  it('denies every folder to the shell, in the sandbox, and to Read, Grep and Glob, as a permission rule', () => {
    for (const root of deniedRoots(INPUT)) {
      expect(settings.sandbox.filesystem.denyRead).toContain(root)
      expect(settings.permissions.deny).toContain(`Read(//${root.replace(/^\/+/, '')}/**)`)
    }
  })

  it('denies the temporary folders by name, whatever else it denies', () => {
    for (const root of ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/private/var/folders']) {
      expect(settings.sandbox.filesystem.denyRead).toContain(root)
      expect(settings.permissions.deny).toContain(`Read(//${root.replace(/^\/+/, '')}/**)`)
    }
  })

  it('re-opens for the shell the files of reopenedPaths only, and none of the folders around them', () => {
    expect(settings.sandbox.filesystem.allowRead).toEqual(reopenedPaths(INPUT))
    expect(JSON.stringify(settings.sandbox.filesystem.allowRead)).not.toContain('lib/node_modules')
  })

  it('makes the run temporary folder, outside every denied folder, an additional directory', () => {
    expect(settings.permissions.additionalDirectories).toEqual(['/Users/dev/.saasfoundryai/bench/runs/sf-bench-abc/tmp'])
    expect(isDenied(settings.permissions.additionalDirectories[0], deniedRoots(INPUT))).toBe(false)
    expect(settingsFor(INPUT).permissions.additionalDirectories).toEqual([])
  })
})
