// The memory sampler of a lifecycle lane, run as a child of the lane (#1279): see memory.ts.
//
//   node --import tsx memory-watch.ts --file <samples.jsonl> --interval-ms 15000 [--tight-interval-ms 5000]
//
// It samples once at start, then every interval (faster while memory is tight), and exits
// on SIGTERM or as soon as the process that started it is gone.
import { isMemoryTight, recordMemorySample, type MemorySources } from './memory'

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const args = process.argv.slice(2)
const file = option(args, '--file')
if (!file) {
  console.error('memory-watch: --file <samples.jsonl> is required')
  process.exit(2)
}
const intervalMs = positive(option(args, '--interval-ms'), 15_000)
const tightIntervalMs = Math.min(intervalMs, positive(option(args, '--tight-interval-ms'), 5_000))
const sources: MemorySources = {
  ...(option(args, '--proc-root') ? { procRoot: option(args, '--proc-root') } : {}),
  ...(option(args, '--cgroup-root') ? { cgroupRoot: option(args, '--cgroup-root') } : {})
}
const parent = process.ppid

let timer: NodeJS.Timeout | undefined
process.once('SIGTERM', () => {
  if (timer) clearTimeout(timer)
  process.exit(0)
})

function tick(): void {
  if (process.ppid !== parent) process.exit(0)
  const sample = recordMemorySample(file!, sources)
  timer = setTimeout(tick, isMemoryTight(sample) ? tightIntervalMs : intervalMs)
}

tick()
