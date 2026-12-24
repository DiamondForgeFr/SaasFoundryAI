import {
  checkReadOnly,
  factsScript,
  frame,
  identifyScript,
  IDENTIFY_PROBE,
  LINUX_PROBES,
  MACOS_PROBES,
  newNonce,
  NONCE_PATTERN,
  PROBE_ID_PATTERN,
  plannedCommands,
  plannedVerifyCommands,
  probesOf,
  SAMPLE_COMMANDS,
  VERIFY_IDENTIFY,
  VERIFY_PROBES,
  verifyScript,
  type Probe
} from '../../../ci/machine/probes'
import { planSampling } from '../../../ci/machine/sampling'
import { NONCE } from './fake-machine'

/**
 * The catalogue is the claim "the machine is unchanged after the analysis" (#1420, AC-1). It is closed twice, and both are pinned here: every entry is
 * a literal that only reads, and the check that the transport runs on every script refuses what is not one of the allowed forms, whoever wrote it.
 */

const plan = (() => {
  const result = planSampling(2, 30)
  if (!result.ok) throw new Error('the plan of the specs does not hold')
  return result.plan
})()

const everyProbe = [IDENTIFY_PROBE, ...LINUX_PROBES, ...MACOS_PROBES]

describe('the catalogue of probes', () => {
  it.each(everyProbe.map((probe) => [probe.id, probe] as const))('%s is a literal that holds its own id shape, no quote and no substitution', (_id, probe) => {
    expect(probe.id).toMatch(PROBE_ID_PATTERN)
    expect(probe.command).not.toContain("'")
    expect(probe.command).not.toContain('${')
    expect(probe.command).not.toContain('$(')
    expect(probe.command).not.toContain('`')
    expect(probe.command).not.toContain('\n')
    expect(probe.what.length).toBeGreaterThan(10)
  })

  it.each(everyProbe.map((probe) => [probe.id, probe] as const))('%s is, framed, accepted by the read-only check', (_id, probe) => {
    expect(checkReadOnly(frame(probe.id, probe.command, NONCE))).toEqual({ ok: true, refused: [] })
  })

  it('has unique ids within a platform, and the sample frame is not one of them', () => {
    for (const probes of [LINUX_PROBES, MACOS_PROBES]) {
      const ids = probes.map((probe) => probe.id)
      expect(new Set(ids).size).toBe(ids.length)
      expect(ids).not.toContain('sample')
      expect(ids).not.toContain('identify')
    }
  })

  it('reads the cores before it samples, and puts what can hang after the samples', () => {
    for (const platform of ['linux', 'macos'] as const) {
      const script = factsScript(platform, NONCE, plan)
      const firstSample = script.indexOf(':sample"')
      for (const probe of probesOf(platform)) {
        const at = script.indexOf(`:${probe.id}"`)
        expect(at).toBeGreaterThan(-1)
        if (probe.slow) expect(at).toBeGreaterThan(script.lastIndexOf(':sample"'))
        else expect(at).toBeLessThan(firstSample)
      }
    }
  })

  it('holds only the commands that were listed: no write, no install, no start, no stop', () => {
    const everything = [...everyProbe.map((probe) => probe.command), ...Object.values(SAMPLE_COMMANDS)].join('\n')
    expect(everything).not.toMatch(/\b(rm|mv|cp|tee|touch|mkdir|chmod|chown|sudo|su|apt|apt-get|yum|dnf|brew|npm|pip|curl|wget|nc|kill|pkill|reboot|shutdown|useradd|crontab)\b/)
    expect(everything).not.toMatch(/\b(start|stop|restart|enable|disable|install|run|exec|pull|rm|prune|build)\b/)
    expect(everything).not.toMatch(/sar -o|sysctl -w|-exec|--delete/)
    // the only redirection is the one the frame adds, and nothing is piped
    expect(everything).not.toMatch(/[<>|]/)
  })

  it('reads the names of processes, never their arguments (which can hold secrets)', () => {
    const ps = [...LINUX_PROBES, ...MACOS_PROBES].filter((probe) => probe.id === 'processes').map((probe) => probe.command)
    // the name is the last column: macOS cuts a name to 16 characters when another column follows it
    expect(ps).toEqual(['ps -eo pcpu=,pmem=,comm=', 'ps -axo pcpu=,pmem=,comm='])
    expect(ps.join(' ')).not.toMatch(/\b(args|command|cmd)\b|aux|-ef|-f\b/)
  })

  // The first `podman ps` of a rootless account creates its storage (`~/.local/share/containers`, a runtime directory) and leaves a pause process behind:
  // that is a change, and the analysis promises none. A running Podman container has a `conmon` process, which the process list already shows.
  // `netstat -anv -p tcp` lists every TCP connection of the machine, with the address of the machine at the other end and the process that holds it: a read of
  // other people's connections that the analysis has no use for. `netstat -anL` lists only the queue of each listening socket and its local address.
  it('reads the listening ports of a Mac from the queues of the listening sockets, never from the list of connections', () => {
    const listening = MACOS_PROBES.find((probe) => probe.id === 'listening')
    expect(listening?.command).toBe('netstat -anL')
    expect(listening?.what).toMatch(/listen/i)
    expect(listening?.what).not.toMatch(/connections/i)
    expect(checkReadOnly('netstat -anv -p tcp').ok).toBe(false)
    expect(checkReadOnly('netstat -an').ok).toBe(false)
    expect(checkReadOnly('netstat -anL').ok).toBe(true)
    expect(checkReadOnly(factsScript('macos', NONCE, plan)).ok).toBe(true)
  })

  it('asks Podman nothing: its first command would create files and start a process on the machine', () => {
    for (const platform of [LINUX_PROBES, MACOS_PROBES]) expect(platform.map((probe) => probe.id)).not.toContain('podman')
    expect([...LINUX_PROBES, ...MACOS_PROBES].map((probe) => probe.command).join('\n')).not.toMatch(/podman/)
    expect(checkReadOnly('podman ps --format "{{.Image}}"').ok).toBe(false)
    expect(checkReadOnly('podman info').ok).toBe(false)
    expect(checkReadOnly('docker ps --format "{{.Image}}"').ok).toBe(true)
  })

  // `ulimit -u` fails in dash ("Illegal option -u", status 2), which is /bin/sh on Debian and Ubuntu: the probe would have said nothing there, and the
  // process limit, a signal of shared hosting, would never have been read. The kernel says it in a file that any shell can print.
  it('reads the process limit of a Linux machine from the kernel, with no shell builtin that dash does not have', () => {
    const procs = (platform: readonly Probe[]) => platform.find((probe) => probe.id === 'host-procs')?.command
    expect(procs(LINUX_PROBES)).toBe('grep "^Max processes" /proc/self/limits')
    expect(procs(MACOS_PROBES)).toBe('ulimit -u')
    expect(LINUX_PROBES.map((probe) => probe.command).join('\n')).not.toMatch(/\bulimit\b/)
    expect(checkReadOnly(factsScript('linux', NONCE, plan)).ok).toBe(true)
  })

  it('lists, for the consent text, every command that runs and the sampling', () => {
    const commands = plannedCommands('linux', plan)
    expect(commands[0]).toBe('uname -srm')
    expect(commands).toContain('nproc')
    expect(commands.some((command) => command.startsWith('cat /proc/loadavg (4 times, 30 seconds apart)'))).toBe(true)
    expect(commands).toContain('docker ps --format "{{.Image}}"')
    expect(plannedCommands('macos', plan)).toContain('vm_stat')
  })
})

// #1423 (FR-CIP-008) — `sf ci machine verify` reads a Linux machine with a catalogue of its own, closed the same way: written out in full, and accepted by the one check
// the transport runs on every script.
describe('the catalogue of the verification (#1423)', () => {
  const every = [VERIFY_IDENTIFY, ...VERIFY_PROBES]

  it.each(every.map((probe) => [probe.id, probe] as const))('%s is a literal that holds its own id shape, no quote and no substitution', (_id, probe) => {
    expect(probe.id).toMatch(PROBE_ID_PATTERN)
    for (const forbidden of ["'", '${', '$(', '`', '\n', '\\']) expect(probe.command).not.toContain(forbidden)
    expect(probe.what.length).toBeGreaterThan(10)
  })

  it.each(every.map((probe) => [probe.id, probe] as const))('%s is, framed, accepted by the read-only check', (_id, probe) => {
    expect(checkReadOnly(frame(probe.id, probe.command, NONCE))).toEqual({ ok: true, refused: [] })
  })

  it('has unique ids, none of which is a probe of the analysis or the sample', () => {
    const ids = every.map((probe) => probe.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).not.toContain('sample')
    expect(ids).toEqual(['identify', 'cgroup2', 'systemd', 'units', 'drop-ins', 'show', 'cgroup', 'listener'])
  })

  it('holds the whole session as one script that the read-only check accepts, in the order of the catalogue', () => {
    const script = verifyScript(NONCE)
    expect(checkReadOnly(script)).toEqual({ ok: true, refused: [] })
    const begins = [...script.matchAll(/echo "@@SF:BEGIN:[0-9a-f]{24}:([a-z0-9.-]+)"/g)].map((match) => match[1])
    expect(begins).toEqual(every.map((probe) => probe.id))
  })

  it('names the services of runners by a pattern, never by a name built from the label or the repository', () => {
    const commands = plannedVerifyCommands()
    expect(commands).toEqual(every.map((probe) => probe.command))
    for (const command of commands.filter((one) => one.includes('actions.runner'))) expect(command).toMatch(/actions\.runner\.\*\.service/)
    expect(commands.join('\n')).not.toMatch(/builder|example|project/)
  })

  it('only reads: no verb of systemctl but show and --version, and no write, no start, no stop, no network', () => {
    const text = plannedVerifyCommands().join('\n')
    const verbs = [...text.matchAll(/systemctl ((?:--version)|(?:[a-z-]+))/g)].map((match) => match[1])
    expect(verbs).toEqual(['--version', 'show'])
    expect(text).not.toMatch(/\b(start|stop|restart|enable|disable|daemon-reload|set-property|kill|rm|tee|touch|mkdir|sudo|curl|wget|ssh|chmod|chown|mv|cp)\b/)
    expect(text).not.toMatch(/[<>|&;]/)
  })

  it('reads the drop-in and the cgroup files with grep of the empty pattern, which prints every line with the name of its file', () => {
    const commands = plannedVerifyCommands()
    expect(commands.filter((command) => command.startsWith('grep -H ""'))).toHaveLength(2)
    expect(commands.find((command) => command.includes('/sys/fs/cgroup/system.slice'))).toContain('cpu.max')
  })

  it('reads the runner processes by name only, with a number, a niceness and a cgroup, never an argument and never another process', () => {
    const command = plannedVerifyCommands().find((one) => one.startsWith('ps '))
    expect(command).toBe('ps -ww -C Runner.Listener -o pid=,ni=,cgroup=')
    expect(command).not.toMatch(/args|cmd|command|-e\b|aux|-f\b/)
  })

  it('refuses a variant of any of its commands: another property, another path, another verb, another flag', () => {
    const variants = [
      'ps -ww -o pid=,ni=,cgroup=',
      'ps -ww -C Runner.Listener -o pid=,args=',
      'ps -ww -C Runner.Listener -o pid=,ni=,cgroup=,args=',
      'ps -ww -C sshd -o pid=,ni=,cgroup=',
      'ps -eo pid=,ni=,cgroup=',
      'ps -ww -C Runner.Listener -o pid=,ni=,cgroup= -e',
      'pgrep -a Runner.Listener',
      'systemctl show --no-pager --property=Id "actions.runner.*.service"',
      'systemctl show --no-pager "actions.runner.*.service"',
      'systemctl show --no-pager --property=Id,LoadState,ActiveState,SubState,Result,NeedDaemonReload,DropInPaths,CPUQuotaPerSecUSec,MemoryMax,MemorySwapMax,OOMPolicy,TasksMax,Nice,CPUWeight,IOSchedulingClass "*"',
      'systemctl status "actions.runner.*.service"',
      'systemctl cat actions.runner.*.service',
      'systemctl restart actions.runner.*.service',
      'ls -la /etc/systemd/system/actions.runner.*.service',
      'ls -d /etc/systemd/system/actions.runner.*.service /root',
      'grep -H "" /etc/shadow',
      'grep -H "" /etc/systemd/system/actions.runner.*.service.d/*.conf',
      'grep -H "" /sys/fs/cgroup/system.slice/*/memory.max',
      'grep -rH "" /sys/fs/cgroup',
      'cat /sys/fs/cgroup/cgroup.controllers',
      'test -x /etc/passwd'
    ]
    for (const variant of variants) expect({ variant, ok: checkReadOnly(frame('show', variant, NONCE)).ok }).toEqual({ variant, ok: false })
  })
})

describe('the scripts', () => {
  it('has a first script that is one framed command', () => {
    const script = identifyScript(NONCE)
    expect(script).toBe(`echo "@@SF:BEGIN:${NONCE}:identify"; uname -srm 2>/dev/null; echo "@@SF:END:${NONCE}:identify:$?"`)
    expect(checkReadOnly(script).ok).toBe(true)
  })

  it.each(['linux', 'macos'] as const)('writes the samples out one after the other for %s, with no loop variable and no arithmetic', (platform) => {
    const script = factsScript(platform, NONCE, plan)
    expect(plan.count).toBe(4)
    expect(script.split(`:sample"`).length - 1).toBe(plan.count) // the begin marker of each sample
    expect(script.match(/sleep 30/g)).toHaveLength(plan.count - 1)
    expect(script).not.toMatch(/\$\(\(|\bseq\b|\bwhile\b|\buntil\b|\$i\b|\$\{/)
    expect(checkReadOnly(script)).toEqual({ ok: true, refused: [] })
  })

  it('holds the loop of the sysstat history only as written in the catalogue', () => {
    const script = factsScript('linux', NONCE, plan)
    expect(script).toContain('for f in /var/log/sa/sa[0-3][0-9] /var/log/sysstat/sa[0-3][0-9]; do test -f "$f" && sar -q -i 3600 -f "$f"; done 2>/dev/null')
    expect(checkReadOnly(script).ok).toBe(true)
  })

  it('keeps the script free of a single quote, which wraps it', () => {
    for (const platform of ['linux', 'macos'] as const) expect(factsScript(platform, NONCE, plan)).not.toContain("'")
  })

  it('refuses a nonce or an id that is not of the allowed shape', () => {
    expect(() => frame('nproc', 'nproc', 'not-a-nonce')).toThrow(/nonce/)
    expect(() => frame('NPROC;rm', 'nproc', NONCE)).toThrow(/probe id/)
    expect(() => frame('x'.repeat(33), 'nproc', NONCE)).toThrow(/probe id/)
  })

  it('generates a nonce of 24 hexadecimal digits that is not the same twice', () => {
    const nonces = new Set(Array.from({ length: 50 }, () => newNonce()))
    expect(nonces.size).toBe(50)
    for (const nonce of nonces) expect(nonce).toMatch(NONCE_PATTERN)
  })
})

describe('the read-only check', () => {
  // each of these is something a command that changes a machine would look like: none is ever accepted
  const refused: Array<[string, string]> = [
    ['a removal', 'rm -rf /tmp/x'],
    ['a write through tee', 'nproc; tee /tmp/x'],
    ['a redirection to a file', 'nproc > /tmp/x'],
    ['an append', 'nproc >> /tmp/x'],
    ['a redirection of the error stream to a file', 'nproc 2>/tmp/x'],
    ['an input redirection', 'cat < /etc/passwd'],
    ['touch', 'touch /tmp/x'],
    ['mkdir', 'mkdir /tmp/x'],
    ['sudo', 'sudo nproc'],
    ['curl', 'curl http://203.0.113.9/x'],
    ['wget', 'wget http://203.0.113.9/x'],
    ['kill', 'kill -9 1'],
    ['a service restart', 'systemctl restart nginx'],
    ['a service start', 'systemctl start nginx'],
    ['systemctl stop', 'systemctl stop nginx'],
    ['systemctl with another verb after list-units', 'systemctl list-units --type=service --state=running --no-pager --plain --no-legend --now'],
    ['docker run', 'docker run --rm alpine true'],
    ['docker exec', 'docker exec web true'],
    ['docker ps with another format', 'docker ps -a'],
    ['sar writing to a file', 'sar -o /tmp/x 1 1'],
    ['sar reading a file that is not the loop variable', 'sar -q -i 3600 -f /var/log/sa/sa01'],
    ['sysctl writing', 'sysctl -w vm.swappiness=1'],
    ['sysctl of another key', 'sysctl -n kern.hostname'],
    ['a command substitution', 'echo $(id)'],
    ['a backtick substitution', 'echo `id`'],
    ['a variable expansion with braces', 'echo ${HOME}'],
    ['a pipe', 'ps -eo pcpu=,pmem=,comm= | sh'],
    ['ps with the name before the numbers, which macOS cuts at 16 characters', 'ps -axo comm=,pcpu=,pmem='],
    ['a pipe to a file reader', 'cat /proc/loadavg | head -n 1'],
    ['ps aux, which carries arguments', 'ps aux'],
    ['ps with arguments', 'ps -eo args='],
    ['cat of another file', 'cat /etc/shadow'],
    ['grep of another file', 'grep "^Max processes" /etc/shadow'],
    ['grep of another pattern', 'grep root /proc/self/limits'],
    ['a recursive grep', 'grep -r password /home'],
    ['head of another file', 'head -n 5 /etc/passwd'],
    ['a line break that starts another command', 'nproc\nrm -rf /'],
    ['a carriage return', 'nproc\rrm -rf /'],
    ['a background command', 'nproc &'],
    ['a lone ampersand between commands', 'nproc & id'],
    ['an or-chain', 'nproc || id'],
    ['a single quote', "echo 'x'"],
    ['a backslash', 'echo \\x'],
    ['a test on a path with a space', 'test -e /usr/local/cp anel'],
    ['a test on a relative path', 'test -e ../../etc/passwd'],
    ['ls of a relative path', 'ls -d home/*'],
    ['ls with another flag', 'ls -la /home'],
    ['a sleep with a variable', 'sleep $x'],
    ['a long sleep', 'sleep 1000'],
    ['an assignment', 'x=1'],
    ['an eval', 'eval nproc'],
    ['an interpreter', 'sh -c nproc'],
    ['a function definition', 'f() { nproc; }'],
    ['an empty script', ''],
    ['a script of spaces', '   ']
  ]
  it.each(refused)('refuses %s', (_name, script) => {
    expect(checkReadOnly(script).ok).toBe(false)
  })

  it('refuses a whole script when one command of many is not in the catalogue', () => {
    const script = `${frame('nproc', 'nproc', NONCE)}; rm -rf /tmp/x; ${frame('disk', 'df -Pk / "$HOME"', NONCE)}`
    const verdict = checkReadOnly(script)
    expect(verdict.ok).toBe(false)
    expect(verdict.refused).toEqual(['rm -rf /tmp/x'])
  })

  it('refuses an end marker that carries something else than the status of the command', () => {
    expect(checkReadOnly(`echo "@@SF:END:${NONCE}:nproc:$(id)"`).ok).toBe(false)
    expect(checkReadOnly(`echo "@@SF:END:${NONCE}:nproc:$?;id"`).ok).toBe(false)
    expect(checkReadOnly(`echo "@@SF:BEGIN:short:nproc"`).ok).toBe(false)
  })

  it('refuses a loop that is not the loop over the files sysstat keeps', () => {
    expect(checkReadOnly('for f in /var/log/sa/sa01; do rm "$f"; done').ok).toBe(false)
    expect(checkReadOnly('for f in /var/log/sa/sa01 $(id); do test -f "$f"; done').ok).toBe(false)
    expect(checkReadOnly('while true; do nproc; done').ok).toBe(false)
  })

  it('accepts a command with its error stream sent to nowhere, and nothing else sent anywhere', () => {
    expect(checkReadOnly('nproc 2>/dev/null').ok).toBe(true)
    expect(checkReadOnly('nproc 2>&1').ok).toBe(false)
    expect(checkReadOnly('nproc 1>/dev/null').ok).toBe(false)
  })
})
