import { spawn } from 'child_process'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'os'
import path from 'path'
import { pathToFileURL } from 'url'

import { SPAWN_LOCK, takeSpawnLock } from '../../../srs/spawn/lock'
import { execFileSync } from '../../helpers/bounded-child'

/** One `sf srs spawn` at a time in a clone (#1579). */
jest.setTimeout(120_000)

const GONE = 999_999_999
let root: string
let clone: string
let folder: string
let file: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sf-spawn-lock-')))
  clone = path.join(root, 'clone')
  folder = path.join(clone, '.git/saasfoundry')
  file = path.join(folder, SPAWN_LOCK)
  execFileSync('git', ['init', '--quiet', clone])
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const hold = (text: string, age = 0): void => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(file, text)
  const at = Date.now() / 1000 - age
  utimesSync(file, at, at)
}
const release = (lock: ReturnType<typeof takeSpawnLock>): void => {
  if (!lock || !('release' in lock)) throw new Error(`no lock was taken: ${JSON.stringify(lock)}`)
  lock.release()
}

describe('the lock of a spawn', () => {
  it('holds the id of the process, refuses another run, and goes away', () => {
    const lock = takeSpawnLock(clone)
    expect(readFileSync(file, 'utf8')).toBe(`${process.pid}\n`)
    expect(takeSpawnLock(clone)).toEqual({ heldBy: { pid: process.pid, files: [file] } })

    release(lock)

    expect(readdirSync(folder)).toEqual([])
    release(takeSpawnLock(clone))
  })

  it('is one for all the worktrees of the clone', () => {
    const git = (...args: string[]): unknown => execFileSync('git', ['-C', clone, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args])
    git('commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'first')
    git('worktree', 'add', '--quiet', path.join(root, 'other'))
    const lock = takeSpawnLock(path.join(root, 'other'))

    expect(takeSpawnLock(clone)).toEqual({ heldBy: { pid: process.pid, files: [file] } })
    release(lock)
  })

  it.each([
    ['its process is gone', `${GONE}\n`, 0],
    ['nothing was written in it, some seconds ago', '', 10]
  ])('is taken over when %s', (_name, text, age) => {
    hold(text, age)

    const lock = takeSpawnLock(clone)

    expect(readFileSync(file, 'utf8')).toBe(`${process.pid}\n`)
    release(lock)
    expect(readdirSync(folder)).toEqual([])
  })

  it.each([
    ['nothing in it yet', '', 0],
    ['something else in it', 'x\n', 100_000]
  ])('is not taken over with %s', (_name, text, age) => {
    hold(text, age)

    expect(takeSpawnLock(clone)).toEqual({ heldBy: { pid: undefined, files: [file] } })
    expect(readFileSync(file, 'utf8')).toBe(text)
  })

  it('a folder in its place is refused, and stays', () => {
    mkdirSync(file, { recursive: true })

    expect(takeSpawnLock(clone)).toEqual({ heldBy: { pid: undefined, files: [file] } })
    expect(existsSync(file)).toBe(true)
  })

  it('a lock that somebody took meanwhile is not released', () => {
    const lock = takeSpawnLock(clone)
    writeFileSync(file, `${GONE}\n`)

    release(lock)

    expect(readFileSync(file, 'utf8')).toBe(`${GONE}\n`)
  })

  it('a takeover that is there, however old, is refused with both files, and none is removed', () => {
    hold(`${GONE}\n`)
    const takeover = `${file}.takeover`
    writeFileSync(takeover, '1\n')
    utimesSync(takeover, 1, 1)

    expect(takeSpawnLock(clone)).toEqual({ heldBy: { files: [file, takeover] } })
    expect(readdirSync(folder).sort()).toEqual([SPAWN_LOCK, `${SPAWN_LOCK}.takeover`])
  })

  it('a lock written just after the dead one was removed by another run stays, and is refused', () => {
    hold(`${GONE}\n`)
    const read = fs.readFileSync
    let reads = 0
    const live = `${process.ppid}\n`
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(((from: string, ...rest: []) => {
      if (from !== file || ++reads !== 2) return read(from, ...rest)
      // This run holds the takeover and reads again: the dead lock is gone, and the live one comes between that read and what follows
      rmSync(file)
      try {
        return read(from, ...rest)
      } finally {
        writeFileSync(file, live)
      }
    }) as typeof fs.readFileSync)
    try {
      expect(takeSpawnLock(clone)).toEqual({ heldBy: { pid: process.ppid, files: [file] } })
    } finally {
      spy.mockRestore()
    }

    expect(reads).toBeGreaterThan(2)
    expect(readFileSync(file, 'utf8')).toBe(live)
    expect(readdirSync(folder)).toEqual([SPAWN_LOCK])
  })

  it('a Git that prints back an option it does not know leaves no folder in the project', () => {
    const real = String(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' })).trim()
    const bin = path.join(root, 'bin')
    mkdirSync(bin)
    // As before 2.31: an unknown option of rev-parse is an answer like another
    writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/bash\necho asked >> '${path.join(root, 'asked')}'\nargs=()\nfor each in "$@"; do\n  case "$each" in --path-format=*) printf '%s\\n' "$each" ;; *) args+=("$each") ;; esac\ndone\nexec '${real}' "\${args[@]}"\n`,
      { mode: 0o755 }
    )
    mkdirSync(path.join(clone, 'sub'))
    // In a process of its own: a PATH set in here does not reach a command the code starts
    const script = path.join(root, 'held.ts')
    writeFileSync(
      script,
      `import { existsSync } from 'node:fs'
import { takeSpawnLock } from ${JSON.stringify(path.resolve(__dirname, '../../../srs/spawn/lock.ts'))}
const lock = takeSpawnLock()
process.stdout.write(existsSync(${JSON.stringify(file)}) ? 'held' : 'elsewhere')
if (lock && 'release' in lock) lock.release()
`
    )
    for (const cwd of [clone, path.join(clone, 'sub')]) {
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
      const said = execFileSync(process.execPath, ['--import', pathToFileURL(require.resolve('tsx')).href, script], { cwd, env, encoding: 'utf8' })
      expect(String(said)).toBe('held')
    }

    expect(readFileSync(path.join(root, 'asked'), 'utf8').split('\n')).toHaveLength(3)
    expect([readdirSync(clone).sort(), readdirSync(path.join(clone, 'sub'))]).toEqual([['.git', 'sub'], []])
  })
  it('there is none outside a clone, and one that cannot be written says so', () => {
    mkdirSync(path.join(root, 'plain'))
    expect(takeSpawnLock(path.join(root, 'plain'))).toBeUndefined()

    writeFileSync(folder, '')
    expect(takeSpawnLock(clone)).toEqual({ unwritable: expect.stringContaining(SPAWN_LOCK) })
    chmodSync(folder, 0o600)
  })

  it('one of many runs that start at once on a lock left behind gets it', async () => {
    const script = path.join(root, 'take.ts')
    writeFileSync(
      script,
      `import { takeSpawnLock } from ${JSON.stringify(path.resolve(__dirname, '../../../srs/spawn/lock.ts'))}
const start = Number(process.argv[3])
while (Date.now() < start);
const lock = takeSpawnLock(process.argv[2])
process.stdout.write(lock && 'release' in lock ? 'taken' : 'refused')
setTimeout(() => undefined, 4000)
`
    )
    hold(`${GONE}\n`)
    const start = String(Date.now() + 3000)
    const runs = await Promise.all(
      Array.from(
        { length: 6 },
        () =>
          new Promise<string>((resolve) => {
            const child = spawn(process.execPath, ['--import', pathToFileURL(require.resolve('tsx')).href, script, clone, start], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 })
            let text = ''
            child.stdout.on('data', (chunk) => (text += String(chunk)))
            child.on('close', () => resolve(text))
          })
      )
    )

    expect(runs.filter((text) => text === 'taken')).toHaveLength(1)
    expect(runs.filter((text) => text === 'refused')).toHaveLength(5)
  })
})
