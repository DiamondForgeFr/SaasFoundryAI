# Discovery: `sf update`

A conversation replaces the CLI's Inquirer prompts to evolve an existing project: reach the additive `full` profile, add a module or apply template updates. It ends on one
`sf update --non-interactive …` command, built by `scripts/plan-update.sh` from an intent JSON. `reference/update-flags.json` is the source of truth for the intent: `fields` (flag, type, default,
`requiresWhen`, and `env` for a secret) and `recommendations` (`dryRun`, `conflictStrategy`, and one entry per module). Read `SKILL.md` first: its rules hold here, and the command is `sf` unless
`scripts/bootstrap-cli.sh` prints another.

`sf update` is additive only. It adds the missing stack or managed harness to reach `full`, and it cannot remove a capability, change an existing stack topology or remove a module: redirect a removal
request to `sf feedback request` and state the limitation.

1. Read the canonical capabilities: `sf status --json --no-network`. Use its top-level `capabilities.technicalStack`, `capabilities.collaborationHarness` and `capabilities.effectiveProfile`, and infer
   no profile from `modules.harness` alone. `scripts/read-project.sh` combines this result with the manifest and the catalogue.
2. Route the request by the effective profile:
   - `harness` to `full`: add the technical stack. Collect its topology and technical choices (structure; database setup, type and credentials; API and web ports; email and S3 setup and credentials;
     `analytics`; `pwa`), keep the manifest's project name and main branch, and ask for no repository URL. Non-interactive mode reports every missing required choice together.
   - `stack` to `full`: add the managed collaboration harness. `--add-modules harness` is a compatible spelling and converges through the same capability decision.
   - `full` to `full`: report a no-op and invent no work.
   - `unknown` or `inconsistent`: report the status remediation and leave the project unchanged.
   - No managed manifest: an external project, not an update target. Code the user keeps gets `sf new --profile harness` in place (`flows/new.md`); a throwaway POC goes through `flows/intake.md` and a
     clean `full` project beside `POC/`.
3. Consult the catalogue for any module: `sf modules list --json`, then `sf modules info <slug> --json`. Propose a module only when the user asks, and none that `.saasfoundry.json` already lists
   (`alreadyInstalled`: a collision is an error). To answer "what should I add next?", read `recommendations.modules`.
4. **Dry-run first, before any question.** Run `sf update --non-interactive --add-modules <slug> --dry-run --json` with the catalogue's slug (`email`, not its provider). It writes nothing, so it waits
   for no ticket, credential or answer: `moduleAddition.requiredForApply` lists what the real run still needs. Parse the JSON object on stdout; diagnostics are on stderr. A blocked plan has
   `mutated: false`: state that nothing changed and show its executable remediation. Skip it only when the user explicitly waives it ("just do it") and the change is one small module.
5. Ask only for what the preview leaves open, and gather the intent: a JSON object matching `fields`, with what the user confirmed and no `secret: true` value. Set `targetProfile` only to add a missing
   managed capability.
6. Materialize the plan: pipe the intent into `scripts/plan-update.sh`. It prints the command, or exits non-zero with a validation message on stderr.
7. Present and confirm: the resulting effective profile, the command, a summary of paths and actions, and the name of each secret variable the user has to set. Run it only after the user approves.

Done when the dry run printed its plan, the user approved it, and the real run exited 0.

## Hard stops

- Inside an existing repository, preview an eligible managed transition with `sf update --target-profile full --dry-run --json`; `sf new --profile full` never runs there, and a throwaway POC is
  rebuilt through `flows/intake.md`. A conflict blocks the whole transition, so promise no merge of an external product with the generated stack: `replace`, `force` and sidecars do not override the
  initial-adoption guard.
- Secrets: only those whose `requiresWhen` holds. `plan-update.sh` omits every `secret: true` field: the user sets the `SF_UPDATE_*` variable its `env` entry names in the shell of the real run, and you
  write that name, never the value, a pasted key included.
- `conflictStrategy` defaults to `save-new`: recommend `keep` when the user has local edits to protect, and `replace` only for "latest upstream, overwrite mine".
- One scan per project: when `sf update` or `sf status` reports a scan the project already runs and no recorded choice (`dependencyScan`), the harness installed no second one and the answer is the
  developer's. Ask once, keep the project's scan or replace it with the harness's, then run what they pick: `sf security scan keep|replace` (`--remove <path>` only for a workflow they named). Never
  choose for them; a delegated agent is refused these commands.
