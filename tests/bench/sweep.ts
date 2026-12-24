import { execFile } from 'node:child_process'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * No process may survive a graded command (#934). Code under test can start a process that outlives jest: a detached child, a new
 * session, a grandchild whose parent died. After every command of the grader the bench finds what was started under the grading
 * folder and kills it, and only then reads anything.
 *
 * A process counts as started under the grading folder when its environment holds the marker of the folder (`SF_BENCH_GRADE_ID`),
 * when its working directory is inside it, or when its command line names it; its descendants go with it, and so do the other members
 * of its process group, when the bench itself created that group.
 *
 * The bench kills only what the command created. It never touches a process that was there before the command started (`before`, a
 * snapshot taken just ahead of it), the bench itself, any ancestor of the bench, and it never kills a group that holds one of
 * those: in such a group it kills only the processes it found by the rules above, one by one, and leaves every other member alone. The
 * same holds for a process that was started after the command by one that was there before (a shell, a terminal multiplexer): it is
 * the bench's to kill only when it names the folder, by its marker, its working directory or its command line.
 *
 * A process that scrubs its environment, leaves the folder and names nothing escapes this: that is a limit, said in the page, and the
 * reason the verdict does not travel through a file and the toolchain is read-only to the code it runs.
 */

export interface Survivor {
  pid: number
  /** The command line, cut at the first environment assignment and at 120 characters. */
  command: string
}

interface Row {
  pid: number
  ppid: number
  pgid: number
  /** When the process started, as `ps` prints it: with the pid, it tells a process from a later one that took the same number. */
  started: string
  line: string
}

/** The processes that were there before a command started. */
export interface ProcessSnapshot {
  readonly born: ReadonlySet<string>
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/

const identity = (row: Pick<Row, 'pid' | 'started'>): string => `${row.pid}@${row.started}`

async function listProcesses(withEnvironment = true): Promise<Row[]> {
  const rows: Row[] = []
  try {
    // macOS: `-E` appends the environment of each process to its command; it is only searched for the marker and never stored or printed.
    // Elsewhere the environment is read from /proc, one process at a time, below.
    const columns = 'pid=,ppid=,pgid=,lstart=,command='
    const args = process.platform === 'darwin' ? ['-axww', ...(withEnvironment ? ['-E'] : []), '-o', columns] : ['-eww', '-o', 'pid=,ppid=,pgid=,lstart=,args=']
    const { stdout } = await execFileAsync('ps', args, { maxBuffer: 256 * 1024 * 1024, timeout: 30_000, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } })
    for (const text of stdout.split('\n')) {
      const match = ROW.exec(text)
      if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), started: match[4], line: match[5] })
    }
  } catch {
    /* no ps: nothing can be found, and the verdict never depended on it */
  }
  if (process.platform === 'linux' && withEnvironment) {
    for (const row of rows)
      row.line += ` ${await readFile(`/proc/${row.pid}/environ`, 'utf8').then(
        (text) => text.split('\0').join(' '),
        () => ''
      )}`
  }
  return rows
}

/** Who is there now. Taken just before a graded command starts, so that the sweep after it knows what it did not create. */
export async function snapshotProcesses(): Promise<ProcessSnapshot> {
  const rows = await listProcesses(false)
  return { born: new Set(rows.map(identity)) }
}

async function workingDirectories(): Promise<Map<number, string>> {
  const result = new Map<number, string>()
  if (process.platform === 'linux') {
    for (const entry of await readdir('/proc').catch(() => [] as string[])) {
      if (/^\d+$/.test(entry))
        await readlink(`/proc/${entry}/cwd`).then(
          (path) => result.set(Number(entry), path),
          () => undefined
        )
    }
    return result
  }
  try {
    const { stdout } = await execFileAsync('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fpn', '-u', String(process.getuid?.() ?? '')], { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 })
    let pid = 0
    for (const text of stdout.split('\n')) {
      if (text.startsWith('p')) pid = Number(text.slice(1))
      else if (text.startsWith('n') && pid > 0) result.set(pid, text.slice(1))
    }
  } catch {
    /* no lsof or it timed out: the marker and the command line still find most of them */
  }
  return result
}

const inside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)

const short = (line: string): string => (line.split(/\s(?=[A-Za-z_][A-Za-z0-9_]*=)/)[0] ?? line).slice(0, 120)

export interface SweepOptions {
  /** The grading folder, as a real path. */
  root: string
  /** The environment assignment every command of this folder carries, `SF_BENCH_GRADE_ID=<id>`. */
  marker: string
  /** Process ids never touched, the bench's own among them. Their groups are never killed as a whole either. */
  keep?: number[]
  /** What was there before the command: never touched, and its groups are never killed as a whole. Without it, only the bench and its ancestors are protected. */
  before?: ProcessSnapshot
  /** The process that is the bench. The current process, and only a spec says otherwise. */
  self?: number
}

/**
 * The processes the sweep must never touch: the bench, every ancestor of the bench, `keep`, and everything that was there before the command.
 * Computed from the rows of each round, so that a pid that took the place of a dead one is never mistaken for it.
 */
function protectedProcesses(rows: Row[], options: SweepOptions): Set<number> {
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  const protectedPids = new Set<number>([options.self ?? process.pid, ...(options.keep ?? [])])
  for (let pid = options.self ?? process.pid, hops = 0; hops < 256; hops += 1) {
    const row = byPid.get(pid)
    if (!row || row.ppid <= 1) break
    protectedPids.add(row.ppid)
    pid = row.ppid
  }
  // The direct parent counts even when `ps` did not list it.
  if ((options.self ?? process.pid) === process.pid) protectedPids.add(process.ppid)
  if (options.before) for (const row of rows) if (options.before.born.has(identity(row))) protectedPids.add(row.pid)
  return protectedPids
}

/**
 * Kills what was started under the grading folder and returns what it killed. Nothing outside it is touched, and nothing that was there before
 * the command, the bench or any ancestor of the bench; a group that holds one of those is never killed as a whole.
 */
export async function sweepGradingProcesses(options: SweepOptions): Promise<Survivor[]> {
  const killed = new Map<number, Survivor>()
  for (let round = 0; round < 4; round += 1) {
    const [rows, directories] = await Promise.all([listProcesses(), workingDirectories()])
    const byPid = new Map(rows.map((row) => [row.pid, row]))
    const protectedPids = protectedProcesses(rows, options)
    // A group is the bench's to kill only when no process the bench must spare is in it.
    const spared = new Set<number>()
    for (const pid of protectedPids) {
      const group = byPid.get(pid)?.pgid
      if (group !== undefined) spared.add(group)
    }
    const targets = new Set<number>()
    for (const row of rows) {
      if (protectedPids.has(row.pid) || row.pid <= 1) continue
      const cwd = directories.get(row.pid)
      if (row.line.includes(options.marker) || (cwd !== undefined && inside(cwd, options.root)) || row.line.includes(options.root)) targets.add(row.pid)
    }
    // Their descendants, then the members of the groups the bench created, whatever session they started.
    let grown = true
    while (grown) {
      grown = false
      const groups = new Set<number>()
      for (const pid of targets) {
        const group = byPid.get(pid)?.pgid
        if (group !== undefined && group > 1 && !spared.has(group)) groups.add(group)
      }
      for (const row of rows) {
        if (targets.has(row.pid) || protectedPids.has(row.pid) || row.pid <= 1) continue
        const parent = byPid.get(row.ppid)
        if ((parent && targets.has(parent.pid)) || groups.has(row.pgid)) {
          targets.add(row.pid)
          grown = true
        }
      }
    }
    if (targets.size === 0) break
    for (const pid of targets) {
      const row = byPid.get(pid)
      if (row && !killed.has(pid)) killed.set(pid, { pid, command: short(row.line) })
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return [...killed.values()]
}
