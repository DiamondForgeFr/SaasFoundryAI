# Hook files of v1.4.0

Byte-exact copies of the files the published v1.4.0 release carries (#1387):

| File                   | Taken from                                  |
| ---------------------- | ------------------------------------------- |
| `claude-settings.json` | `.claude/settings.json` at the `v1.4.0` tag |
| `codex-hooks.json`     | `.codex/hooks.json` at the `v1.4.0` tag     |

They hold the guard command as v1.4.0 wrote it into every project it installed or updated. It changed afterwards (the filter of the hook line also lets through a payload that mentions `security` then
`scan`, or `security` then `declare`, so that the guard can refuse `sf security scan keep|replace|clear` and `sf security declare --molten …` to a delegated agent: whose dependency scan the project
runs is the developer's choice), and the merge only adds a command whose exact string is missing, so the old one has to be recognised by its exact text to be replaced and not left beside the new one.
`V1_4_0_GUARD_COMMANDS` in `src/harness/guard-hook.ts` is that text, written out as literals; the golden spec reads these files and checks the two agree.

Do not edit the JSON files: the bytes are the fixture. To check them again against the tag:

```sh
git show v1.4.0:.claude/settings.json | diff - src/__tests__/fixtures/harness/v1.4.0/claude-settings.json
git show v1.4.0:.codex/hooks.json | diff - src/__tests__/fixtures/harness/v1.4.0/codex-hooks.json
```
