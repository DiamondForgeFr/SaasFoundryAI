# Synthetic machine fixtures

These fixtures are **synthetic**. They were written by hand from the documented output format of each command. **They were not recorded from a real machine**, and no spec connects to one: the analysis
of a lent machine (`src/ci/machine/`, #1420) is replayed against them.

A fixture is the output a machine of that kind would give, so it shows the shape each parser reads and not what any provider really prints. A real machine can differ (another version of a command,
another locale, another column). That is the reason for the hostile-output specs, and the reason this folder says what it is: **a green spec on these files is not a measurement of a real machine.**

## What the formats were checked against

A fixture written from memory is where a wrong format hides (a decimal comma, a column cut at 16 characters, an option a shell does not have), so the **shape** of each command's output was compared
with the real thing, and the fixtures were corrected where they differed. Only the shape was kept: no output of any machine is stored here.

- The macOS commands (`sysctl`, `vm_stat`, `df`, `ps`, `netstat -anL`, `ulimit -u`) were run on a Mac, under the `C` locale and under a French one, and each parser was run on what they printed.
- `nproc`, `df`, `ps`, `/proc/meminfo`, `/proc/loadavg`, `/proc/self/limits` and `ulimit -u` under dash were run in a disposable Ubuntu container with no network.
- **Not checked** against a real system: `ss`, `systemctl list-units`, `sar` (sysstat), `docker ps`, and the Linux and macOS output of any provider's own tooling. Those fixtures are still written from
  the documented format, and a green spec on them says only that the parser reads that format.

Names are invented (host names such as `vps-demo`, accounts such as `site01`, images such as `example/web-app`). The only addresses are the wildcard and loopback addresses a listening socket shows and
the ranges reserved for documentation (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`). There is no real host, account, credential or path of any computer in here, and the repository is public,
so nothing recorded from a real machine may be added: `fixtures.spec.ts` refuses an address outside those ranges.

## Layout

One folder per machine, one file per probe of the catalogue (`src/ci/machine/probes.ts`), named by the probe id:

- `<probe-id>.txt` is what the command wrote on its standard output, exactly (a trailing line feed included). A probe with **no file and no entry in `exit-codes.json`** is a command that is not there:
  it ends with status 127, as a shell says for a command it cannot find.
- `exit-codes.json`, when present, gives the status of the probes that did not end with 0: for example `{ "host-cpanel": 1 }`, which is how `test -e` says "not there". Such a probe writes its file
  when it has one and nothing otherwise.
- `samples.txt` holds one line per sample of the load (`cat /proc/loadavg` on Linux, `sysctl -n vm.loadavg` on macOS). The replay gives them in order and starts again at the first when the analysis
  asks for more lines than the file holds.
- `identify.txt` is the output of `uname -srm`.

## Machines

| Folder          | What it stands for                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `linux-vps`     | A four-core virtual server: nginx, PostgreSQL and Docker, a root shell, and two days of sysstat history with a quiet night.        |
| `shared-cpanel` | A shared web hosting account on a CloudLinux server with cPanel: a jailed shell, a low process limit, many `public_html` accounts. |
| `macos-mini`    | A ten-core Apple silicon Mac mini with a Postgres server and a Node process, and neither Docker nor Podman.                        |

The specs derive the other cases (no sysstat history, a refused Docker, a Windows kernel, hostile text, a forged marker) from these by overriding one probe in code, so that the hostile bytes stay
escapes in the specs and never appear as characters in a file.
