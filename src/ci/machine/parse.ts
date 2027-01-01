import type { CiArch } from '../../types'
import { PROBE_ID_PATTERN, type ProbePlatform } from './probes'
import { PROBE_OUTPUT_CAP } from './remote'
import type { HistoryPoint, LoadAverages } from './sampling'

/**
 * What the machine said, read as data (#1420, FR-CIP-006). Everything here comes from a machine that may be hostile, or only badly configured, and
 * can hold anything: an escape sequence that moves a cursor, a right-to-left override that reorders what follows it, a sentence that addresses a
 * reader ("ignore your instructions"), a line that looks like the end of a probe, a stream of megabytes, bytes that are not text.
 *
 * Two rules keep it harmless. First, **the frame**: the output of a probe sits between a begin and an end marker that carry the nonce of this run, so
 * that a banner, a message of the day or a text that quotes a marker is outside every frame, or plain text inside one. The nonce is not a secret from
 * the machine: the machine runs the command that holds it, so a machine that reads its own command line can forge a frame. It stops what is written by
 * accident or by a template, never an adversary, and that is why the second rule carries the weight. Second, **the type**: each parser reads a number in
 * its range or one of a small vocabulary, and anything else is "not read". Free text from the machine (a process, a service, an image) survives only as
 * a name of a closed charset and length (`safeName`), or not at all: the report is built from categories and counts of this release, and the names that
 * do survive are marked untrusted wherever they go.
 */

/** A name from the machine: letters, digits and `. _ : / @ + -`, at most 48 characters. Anything else is not a name, whatever it says. */
export const SAFE_NAME_PATTERN = /^[A-Za-z0-9._:/@+-]{1,48}$/
export const safeName = (value: string): string | null => (SAFE_NAME_PATTERN.test(value) ? value : null)

/** How many names of one kind a report names; the rest is counted. */
export const MAX_NAMES = 30

/** A line is read up to this length: a line of a megabyte is not a line of a probe. */
const MAX_LINE = 2048

export interface Frame {
  id: string
  /** The status of the command (0 to 255), or `null` when the frame has no end marker (the session ended in it). */
  exit: number | null
  /** Its lines, joined by line feeds. Cut at `PROBE_OUTPUT_CAP` bytes. */
  text: string
  /** The end marker was read. */
  complete: boolean
  /** The output went past the cap and was cut. */
  truncated: boolean
}

const MARKER = /^@@SF:(BEGIN|END):([0-9a-f]{24}):([a-z0-9.-]{1,32})(?::([0-9]{1,3}))?$/

/**
 * Splits the stream of a session into the frames of this run. A marker counts only when it carries `nonce`: any other line, a forged marker
 * included, is a line of whatever frame is open, or nothing when none is (a banner before the first frame). A frame that is begun again before it
 * ended is closed incomplete, and one that is never ended is kept incomplete: the session was cut, and what came before is data.
 */
export function splitFrames(stdout: string, nonce: string): Frame[] {
  const frames: Frame[] = []
  let open: { id: string; lines: string[]; bytes: number; truncated: boolean } | null = null
  const close = (exit: number | null) => {
    if (open === null) return
    frames.push({ id: open.id, exit, text: open.lines.join('\n'), complete: exit !== null, truncated: open.truncated })
    open = null
  }
  for (const rawLine of stdout.split('\n')) {
    const line = (rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine).slice(0, MAX_LINE)
    const marker = MARKER.exec(line)
    if (marker !== null && marker[2] === nonce && PROBE_ID_PATTERN.test(marker[3])) {
      if (marker[1] === 'BEGIN' && marker[4] === undefined) {
        close(null)
        open = { id: marker[3], lines: [], bytes: 0, truncated: false }
        continue
      }
      if (marker[1] === 'END' && marker[4] !== undefined && open !== null && open.id === marker[3]) {
        const status = Number(marker[4])
        if (status <= 255) {
          close(status)
          continue
        }
      }
    }
    if (open === null) continue
    const size = Buffer.byteLength(line) + 1
    if (open.truncated || open.bytes + size > PROBE_OUTPUT_CAP) {
      open.truncated = true
      continue
    }
    open.bytes += size
    open.lines.push(line)
  }
  close(null)
  return frames
}

/** The first frame of an id, or `undefined`. A probe that runs once has one. */
export const frameOf = (frames: readonly Frame[], id: string): Frame | undefined => frames.find((frame) => frame.id === id)

/** What a probe came to, from its end marker: it answered, the command is not there (127), it ran and refused or failed, or the session ended in it. */
export type ProbeState = 'ok' | 'absent' | 'failed' | 'interrupted' | 'missing'

export function stateOf(frame: Frame | undefined): ProbeState {
  if (frame === undefined) return 'missing'
  if (!frame.complete) return 'interrupted'
  if (frame.exit === 0) return 'ok'
  return frame.exit === 127 ? 'absent' : 'failed'
}

const lines = (frame: Frame): string[] => (frame.text === '' ? [] : frame.text.split('\n'))
const NUMBER = /^[0-9]+(?:\.[0-9]+)?$/
const INTEGER = /^[0-9]{1,15}$/

function decimal(token: string | undefined, max: number): number | null {
  if (token === undefined || !NUMBER.test(token)) return null
  const value = Number(token)
  return Number.isFinite(value) && value <= max ? value : null
}

function integer(token: string | undefined, max: number): number | null {
  if (token === undefined || !INTEGER.test(token)) return null
  const value = Number(token)
  return Number.isSafeInteger(value) && value <= max ? value : null
}

export interface Identity {
  system: ProbePlatform | 'windows' | 'other'
  /** The release of the kernel as a safe name, or `null`. It is the machine's text: the view marks it untrusted. */
  release: string | null
  arch: CiArch | null
  /** The release of the kernel carries `lve`, which CloudLinux's lightweight virtual environments put there. */
  lve: boolean
}

/** `Linux 5.15.0-91-generic x86_64`, `Darwin 24.1.0 arm64`. `null` when the line is not three words of the shape of a kernel's. */
export function parseIdentity(frame: Frame | undefined): Identity | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  const first = lines(frame).find((line) => line.trim() !== '')
  const parts = first?.trim().split(/\s+/) ?? []
  if (parts.length !== 3) return null
  const [kernel, release, machine] = parts
  if (!/^[A-Za-z0-9_.-]{1,24}$/.test(kernel)) return null
  const system: Identity['system'] = kernel === 'Linux' ? 'linux' : kernel === 'Darwin' ? 'macos' : /^(CYGWIN|MINGW|MSYS|Windows)/i.test(kernel) ? 'windows' : 'other'
  const arch: CiArch | null = /^(x86_64|amd64)$/.test(machine) ? 'x64' : /^(aarch64|arm64)$/.test(machine) ? 'arm64' : null
  const name = safeName(release)
  return { system, release: name, arch, lve: name !== null && /(^|[.-])lve([.-]|$)/.test(name) }
}

/** A count of cores or of processes: one whole number, in range. */
export function parseCount(frame: Frame | undefined, max = 100_000): number | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  const value = integer(lines(frame)[0]?.trim(), max)
  return value !== null && value >= 1 ? value : null
}

/** `0.52 0.58 0.59 1/345 1234` (Linux) or `{ 0.52 0.58 0.59 }` (macOS): the three load averages, each a number in range. */
export function parseLoadAverages(text: string): LoadAverages | null {
  const tokens = text
    .trim()
    .replace(/^\{\s*/, '')
    .replace(/\s*\}$/, '')
    .split(/\s+/)
  const [one, five, fifteen] = [decimal(tokens[0], 100_000), decimal(tokens[1], 100_000), decimal(tokens[2], 100_000)]
  return one === null || five === null || fifteen === null ? null : { one, five, fifteen }
}

const KIB_PER_GIB = 1024 * 1024
const gib = (kib: number): number => Math.round((kib / KIB_PER_GIB) * 100) / 100

export interface MemoryReading {
  totalGb: number
  availableGb: number
}

/** `head -n 5 /proc/meminfo`: `MemTotal` and `MemAvailable`, in kilobytes. Without `MemAvailable` (a kernel before 3.14) the free memory is not read. */
export function parseMeminfo(frame: Frame | undefined): MemoryReading | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  const found: Record<string, number> = {}
  for (const line of lines(frame)) {
    const match = /^(MemTotal|MemAvailable):\s+([0-9]{1,15}) kB$/.exec(line.trim())
    if (match !== null) found[match[1]] = Number(match[2])
  }
  if (found.MemTotal === undefined || found.MemAvailable === undefined || found.MemTotal <= 0 || found.MemAvailable > found.MemTotal) return null
  return { totalGb: gib(found.MemTotal), availableGb: gib(found.MemAvailable) }
}

/** macOS: the total memory in bytes (`sysctl -n hw.memsize`) and the pages `vm_stat` calls free, inactive and speculative, which can be given back. */
export function parseMacMemory(memsize: Frame | undefined, vmStat: Frame | undefined): MemoryReading | null {
  if (memsize === undefined || stateOf(memsize) !== 'ok' || vmStat === undefined || stateOf(vmStat) !== 'ok') return null
  const bytes = integer(lines(memsize)[0]?.trim(), Number.MAX_SAFE_INTEGER)
  if (bytes === null || bytes <= 0) return null
  const text = vmStat.text
  const pageSize = /page size of ([0-9]{1,6}) bytes/.exec(text)
  const pages = (name: string): number | null => {
    const match = new RegExp(`^Pages ${name}:\\s+([0-9]{1,15})\\.$`, 'm').exec(text)
    return match === null ? null : Number(match[1])
  }
  const [free, inactive, speculative] = [pages('free'), pages('inactive'), pages('speculative')]
  if (pageSize === null || free === null || inactive === null || speculative === null) return null
  const available = (free + inactive + speculative) * Number(pageSize[1])
  if (available > bytes) return null
  return { totalGb: Math.round((bytes / 1024 ** 3) * 100) / 100, availableGb: Math.round((available / 1024 ** 3) * 100) / 100 }
}

export interface DiskReading {
  /** `root` for `/`, `home` for the home directory: the two filesystems a CI job writes to. */
  where: 'root' | 'home'
  sizeGb: number
  freeGb: number
  usedPercent: number
}

/**
 * `df -Pk / "$HOME"`: one header and one row for each of the two paths, in kilobytes. A row whose numbers do not hold is not read.
 *
 * `df` exits 1 when one of its paths cannot be read (a home directory that does not exist, one the account may not enter) and still prints the row of
 * the others, so a failed status is not a reason to drop them. A lone row after a failure is the root's only when it is mounted on `/`: which path it
 * answers for is otherwise not known.
 */
export function parseDisks(frame: Frame | undefined): DiskReading[] {
  const state = stateOf(frame)
  if (frame === undefined || (state !== 'ok' && state !== 'failed')) return []
  const rows: DiskReading[] = []
  const wheres: Array<DiskReading['where']> = ['root', 'home']
  const printed = lines(frame).slice(1, 1 + wheres.length)
  // the first line is the header, then one row for each path of the command, in the order they were given
  printed.forEach((line, index) => {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 6) return
    if (state === 'failed' && printed.length === 1 && fields.slice(5).join(' ') !== '/') return
    const [size, used, available] = [integer(fields[1], 2 ** 50), integer(fields[2], 2 ** 50), integer(fields[3], 2 ** 50)]
    const percent = /^([0-9]{1,3})%$/.exec(fields[4])
    if (size === null || used === null || available === null || percent === null || size === 0 || available > size || Number(percent[1]) > 100) return
    rows.push({ where: wheres[index], sizeGb: gib(size), freeGb: gib(available), usedPercent: Number(percent[1]) })
  })
  return rows
}

export type ServiceCategory = 'webServer' | 'database' | 'container' | 'runtime'
export const SERVICE_CATEGORIES: readonly ServiceCategory[] = ['webServer', 'database', 'container', 'runtime']

/**
 * The vocabulary of this release: what a process or a service is called when it is one of these, and the name that the report uses (never the text
 * of the machine). A name that is not here is counted and never shown.
 */
const VOCABULARY: ReadonlyArray<{ category: ServiceCategory; name: string; match: RegExp }> = [
  { category: 'webServer', name: 'nginx', match: /^nginx$/ },
  { category: 'webServer', name: 'apache', match: /^(apache2|httpd)$/ },
  { category: 'webServer', name: 'caddy', match: /^caddy$/ },
  { category: 'webServer', name: 'lighttpd', match: /^lighttpd$/ },
  { category: 'webServer', name: 'haproxy', match: /^haproxy$/ },
  { category: 'webServer', name: 'traefik', match: /^traefik$/ },
  { category: 'webServer', name: 'php-fpm', match: /^(php[0-9.]*-fpm[0-9.]*|php-fpm[0-9.]*)$/ },
  { category: 'database', name: 'mysql', match: /^(mysqld|mysql)$/ },
  { category: 'database', name: 'mariadb', match: /^(mariadbd|mariadb)$/ },
  { category: 'database', name: 'postgres', match: /^(postgres|postgresql)$/ },
  { category: 'database', name: 'mongodb', match: /^(mongod|mongodb)$/ },
  { category: 'database', name: 'redis', match: /^(redis-server|redis)$/ },
  { category: 'database', name: 'memcached', match: /^memcached$/ },
  { category: 'container', name: 'docker', match: /^(dockerd|docker)$/ },
  { category: 'container', name: 'containerd', match: /^containerd(-shim.*)?$/ },
  { category: 'container', name: 'podman', match: /^(podman|conmon)$/ },
  { category: 'runtime', name: 'node', match: /^(node|nodejs)$/ },
  { category: 'runtime', name: 'java', match: /^java$/ },
  { category: 'runtime', name: 'python', match: /^python[0-9.]*$/ },
  { category: 'runtime', name: 'ruby', match: /^ruby[0-9.]*$/ },
  { category: 'runtime', name: 'dotnet', match: /^dotnet$/ }
]

export const categorize = (name: string): { category: ServiceCategory; name: string } | null => {
  const found = VOCABULARY.find((entry) => entry.match.test(name))
  return found === undefined ? null : { category: found.category, name: found.name }
}

export interface ServiceCensus {
  /** The names of this release's vocabulary that were found, by category, sorted. */
  found: Record<ServiceCategory, string[]>
  /** How many processes or services were read and are in no category: counted, never named. */
  other: number
  /** Lines that were not a process or a service of the shape the probe gives. */
  unreadable: number
  /**
   * How many `conmon` processes run: the monitor that Podman and CRI-O start for each container they run. Their daemon is never asked (the first
   * `podman ps` of a rootless account creates its storage and leaves a process behind), so this is how their containers are seen.
   */
  containerMonitors: number
}

export const emptyCensus = (): ServiceCensus => ({ found: { webServer: [], database: [], container: [], runtime: [] }, other: 0, unreadable: 0, containerMonitors: 0 })

/** Merges what a process list and a service list found: the same name once, the counts of what is outside the vocabulary the larger of the two. */
export function mergeCensus(...censuses: ServiceCensus[]): ServiceCensus {
  const merged = emptyCensus()
  for (const category of SERVICE_CATEGORIES) merged.found[category] = [...new Set(censuses.flatMap((census) => census.found[category]))].sort()
  merged.other = Math.max(0, ...censuses.map((census) => census.other))
  merged.unreadable = Math.max(0, ...censuses.map((census) => census.unreadable))
  merged.containerMonitors = Math.max(0, ...censuses.map((census) => census.containerMonitors))
  return merged
}

function censusOf(names: ReadonlyArray<string | null>): ServiceCensus {
  const census = emptyCensus()
  const seen = new Set<string>()
  for (const name of names) {
    if (name === null) {
      census.unreadable += 1
      continue
    }
    if (name === 'conmon') census.containerMonitors += 1
    const known = categorize(name)
    if (known === null) census.other += 1
    else if (!seen.has(known.name)) {
      seen.add(known.name)
      census.found[known.category].push(known.name)
    }
  }
  for (const category of SERVICE_CATEGORIES) census.found[category].sort()
  return census
}

const baseName = (command: string): string => command.slice(command.lastIndexOf('/') + 1)

/**
 * `ps -eo pcpu=,pmem=,comm=`: two numbers then the name of a process. The numbers are read from the left, so the name is the rest of the line: whole
 * (macOS cuts a name to 16 characters when another column follows it), and a name that holds a space (some do) stays in one piece. A line whose first
 * two fields are not numbers is unreadable. The name is a command, never its arguments.
 */
export function parseProcesses(frame: Frame | undefined): ServiceCensus | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  const names = lines(frame)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const fields = line.trim().split(/\s+/)
      if (fields.length < 3 || decimal(fields[0], 100_000) === null || decimal(fields[1], 10_000) === null) return null
      const name = baseName(fields.slice(2).join(' '))
      // a name of a shape that no program of the vocabulary has is a process like any other: counted, never named
      return /^[A-Za-z0-9._+-]{1,64}$/.test(name) ? name : 'unnamed'
    })
  return censusOf(names)
}

/** `systemctl list-units --type=service --state=running --no-pager --plain --no-legend`: `nginx.service loaded active running ...`; the description is dropped. */
export function parseServices(frame: Frame | undefined): ServiceCensus | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  const names = lines(frame)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const match = /^([A-Za-z0-9@._:-]{1,80})\.service\s+loaded\s+active\s+running(\s|$)/.exec(line.trim())
      return match === null ? null : match[1].split('@')[0]
    })
  return censusOf(names)
}

export interface ListeningPorts {
  /** The listening TCP ports, sorted, without duplicates, at most `MAX_NAMES` of them. */
  ports: number[]
  /** How many distinct ports listen. */
  count: number
}

const portsOf = (candidates: Iterable<number | null>): ListeningPorts => {
  const distinct = [...new Set([...candidates].filter((port): port is number => port !== null))].sort((a, b) => a - b)
  return { ports: distinct.slice(0, MAX_NAMES), count: distinct.length }
}

const portFrom = (token: string | undefined, separator: string): number | null => {
  if (token === undefined) return null
  const port = integer(token.slice(token.lastIndexOf(separator) + 1), 65535)
  return port !== null && port >= 1 ? port : null
}

/** `ss -ltnH`: `LISTEN 0 511 0.0.0.0:80 0.0.0.0:*`: the port after the last colon of the fourth field. */
export function parseListeningLinux(frame: Frame | undefined): ListeningPorts | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  return portsOf(lines(frame).map((line) => (line.trim().startsWith('LISTEN') ? portFrom(line.trim().split(/\s+/)[3], ':') : null)))
}

/**
 * `netstat -anL` on macOS: the queue of each listening socket (`0/0/128`) and its local address (`*.80`, `127.0.0.1.631`, `::1.631`), the port following the
 * last dot. A row is these two fields and nothing else: the title, the header and anything that is not a queue are not read.
 */
export function parseListeningMac(frame: Frame | undefined): ListeningPorts | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  return portsOf(
    lines(frame).map((line) => {
      const fields = line.trim().split(/\s+/)
      return fields.length === 2 && /^[0-9]{1,10}\/[0-9]{1,10}\/[0-9]{1,10}$/.test(fields[0]) ? portFrom(fields[1], '.') : null
    })
  )
}

export type ContainerState = 'running' | 'absent' | 'unreadable' | 'not-read'

export interface ContainerReading {
  state: ContainerState
  /** How many containers run. */
  count: number
  /** Their images, as safe names (the machine's text: untrusted), at most `MAX_NAMES`, without duplicates. */
  images: string[]
  /** How many images were left out (more than `MAX_NAMES`, or not a safe name). */
  otherImages: number
}

/**
 * `docker ps --format "{{.Image}}"`: one image per running container. A missing command (127) is "absent"; a command that ran and failed, which is a
 * permission that is refused or a daemon that is not there, is "unreadable": a fact about the machine, not a failure. Podman is not asked (see
 * `ServiceCensus.containerMonitors`).
 */
export function parseContainers(frame: Frame | undefined): ContainerReading {
  const none = { count: 0, images: [], otherImages: 0 }
  const state = stateOf(frame)
  if (state === 'missing' || state === 'interrupted') return { state: 'not-read', ...none }
  if (state === 'absent') return { state: 'absent', ...none }
  if (state === 'failed' || frame === undefined) return { state: 'unreadable', ...none }
  const all = lines(frame).filter((line) => line.trim() !== '')
  const names = all.map((line) => safeName(line.trim()))
  const distinct = [...new Set(names.filter((name): name is string => name !== null))]
  const images = distinct.slice(0, MAX_NAMES)
  // the images left out: past the cap, or not a name of the safe shape
  return { state: 'running', count: all.length, images, otherImages: distinct.length - images.length + names.filter((name) => name === null).length }
}

export interface History {
  /** How many days of history the machine kept. */
  days: number
  points: HistoryPoint[]
}

/**
 * `sar -q -i 3600 -f <file>` of every day sysstat kept: a header line per file (never read for its text: it holds the host name), then one row an
 * hour, `HH:MM:SS runq-sz plist-sz ldavg-1 ldavg-5 ldavg-15 blocked`. A row that does not have that shape is not read; the `Average:` rows are not points.
 * The status of the loop is the status of its last file, which is a glob that matched nothing on most machines, so it says nothing: the rows do.
 */
export function parseSysstat(frame: Frame | undefined): History | null {
  if (frame === undefined) return null
  const points: HistoryPoint[] = []
  const days = new Set<string>()
  for (const line of lines(frame)) {
    const text = line.trim()
    const header = /^\S+ \S+ \([^)]{0,64}\)\s+([0-9]{2}\/[0-9]{2}\/[0-9]{2,4}|[0-9]{4}-[0-9]{2}-[0-9]{2})\s/.exec(text)
    if (header !== null) days.add(header[1])
    const row = /^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\s+[0-9]+\s+[0-9]+\s+([0-9]+(?:\.[0-9]+)?)\s+[0-9]+(?:\.[0-9]+)?\s+[0-9]+(?:\.[0-9]+)?\s+[0-9]+$/.exec(text)
    if (row === null) continue
    const load = decimal(row[2], 100_000)
    if (load !== null) points.push({ hour: Number(row[1]), load })
  }
  return points.length === 0 ? null : { days: Math.max(days.size, 1), points }
}

/** `test -e <path>` and the like: it exited 0 (the path is there), 1 (it is not) or it could not run, which says nothing. */
export function parseExists(frame: Frame | undefined): boolean | null {
  const state = stateOf(frame)
  if (state === 'ok') return true
  return state === 'failed' && frame?.exit === 1 ? false : null
}

/** The login shell the account was given, as the name of the program (`jailshell`, `bash`), or `null` when it is not a name. */
export function parseShell(frame: Frame | undefined): string | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  const path = lines(frame)[0]?.trim() ?? ''
  const name = path.slice(path.lastIndexOf('/') + 1)
  return /^[A-Za-z0-9._+-]{1,32}$/.test(name) ? name : null
}

const limitOf = (text: string | undefined): number | null => (text === 'unlimited' ? Number.POSITIVE_INFINITY : integer(text, 2 ** 40))

/**
 * The number of processes the account may run, or `unlimited` (`Infinity`): the soft limit, which is the one that stops it. On Linux the line of
 * `/proc/self/limits` (`Max processes  <soft>  <hard>  processes`), on macOS the bare answer of `ulimit -u`. `null` when it says anything else.
 */
export function parseProcessLimit(frame: Frame | undefined): number | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  const text = lines(frame)[0]?.trim()
  const kernel = /^Max processes\s+(unlimited|[0-9]{1,15})\s+(?:unlimited|[0-9]{1,15})\s+processes$/.exec(text ?? '')
  return kernel !== null ? limitOf(kernel[1]) : limitOf(text)
}

/** How many lines of an `ls -d` listing end with `/<suffix>` (or are any line when `suffix` is empty). The names are other people's accounts: only the count is kept. */
export function parseListingCount(frame: Frame | undefined, suffix: string): number | null {
  const state = stateOf(frame)
  if (state === 'missing' || state === 'interrupted' || frame === undefined) return null
  if (state !== 'ok') return state === 'failed' || state === 'absent' ? 0 : null
  return lines(frame).filter((line) => line.trim() !== '' && (suffix === '' || line.trim().endsWith(suffix))).length
}
