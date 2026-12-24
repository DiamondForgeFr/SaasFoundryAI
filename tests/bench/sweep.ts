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
 * when its working directory is inside it, or when its command line names it; its descendants and its process group go with it. A
 * process that scrubs its environment, leaves the folder and names nothing escapes this: that is a limit, said in the page, and the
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
  line: string
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/

async function listProcesses(): Promise<Row[]> {
  const rows: Row[] = []
  try {
    // macOS: `-E` appends the environment of each process to its command; it is only searched for the marker and never stored or printed.
    // Elsewhere the environment is read from /proc, one process at a time, by `workingDirectories`' sibling below.
    const args = process.platform === 'darwin' ? ['-axww', '-E', '-o', 'pid=,ppid=,pgid=,command='] : ['-eww', '-o', 'pid=,ppid=,pgid=,args=']
    const { stdout } = await execFileAsync('ps', args, { maxBuffer: 256 * 1024 * 1024, timeout: 30_000 })
    for (const text of stdout.split('\n')) {
      const match = ROW.exec(text)
      if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), line: match[4] })
    }
  } catch {
    /* no ps: nothing can be found, and the verdict never depended on it */
  }
  if (process.platform === 'linux') {
    for (const row of rows)
      row.line += ` ${await readFile(`/proc/${row.pid}/environ`, 'utf8').then(
        (text) => text.split('\0').join(' '),
        () => ''
      )}`
  }
  return rows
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
  /** Process ids never touched, the bench's own among them. */
  keep?: number[]
}

/** Kills everything started under the grading folder and returns what it killed. Nothing outside it is touched. */
export async function sweepGradingProcesses(options: SweepOptions): Promise<Survivor[]> {
  const killed = new Map<number, Survivor>()
  const keep = new Set<number>([process.pid, process.ppid, ...(options.keep ?? [])])
  for (let round = 0; round < 4; round += 1) {
    const [rows, directories] = await Promise.all([listProcesses(), workingDirectories()])
    const own = rows.find((row) => row.pid === process.pid)
    const ownGroup = own?.pgid ?? -1
    const byPid = new Map(rows.map((row) => [row.pid, row]))
    const targets = new Set<number>()
    for (const row of rows) {
      if (keep.has(row.pid) || row.pid <= 1) continue
      const cwd = directories.get(row.pid)
      if (row.line.includes(options.marker) || (cwd !== undefined && inside(cwd, options.root)) || row.line.includes(options.root)) targets.add(row.pid)
    }
    // Their descendants, then the members of their groups, whatever session they started.
    let grown = true
    while (grown) {
      grown = false
      for (const row of rows) {
        if (targets.has(row.pid) || keep.has(row.pid) || row.pid <= 1) continue
        const parent = byPid.get(row.ppid)
        const sameGroup = row.pgid > 1 && row.pgid !== ownGroup && [...targets].some((pid) => byPid.get(pid)?.pgid === row.pgid)
        if ((parent && targets.has(parent.pid)) || sameGroup) {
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
