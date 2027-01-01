# Conversational hook: details

Read from `SKILL.md`, "Conversational eval hook", when an `update-fr` or `update-epic` patch is refused or stops midway, or when the user wants the reminders silenced.

## The `update-fr` patch

The patch names the FR by its id and the fields that change; `change` words the line recorded in the version, and `versionPageId` records it on another version.

- **Fields.** `title`, `description`, `priority` (`P1`, `P2` or `P3`), `complexity`, `endpoint`, `requestBody`, `securityRationale`, `acceptanceCriteria` and `validationRules`. A list takes the whole
  array, which replaces it and keeps its order, or `{ add, remove, replace }`, which edits it entry by entry (`remove` by exact text; an entry already listed is not repeated; one that is not listed
  only warns). `urRefs`, `dsRefs` and `tcRefs` take ids of the feature's UR, DS or TC rows (list or `{ add, remove }`), whose Related FR follows. `id`, `group`, an empty patch and an unknown field
  exit 2. `pageId` names the FR page when two pages carry the same id.
- **Criteria by id.** A criterion is `AC-<n>`: the label it opens with, else its position. `replace: [{ "id": "AC-2", "text": "…" }]` rewrites it where it stands, `remove: [{ "id": "AC-3" }]` drops a
  labelled one, `add` appends. A position beside an earlier removal is refused.
- **For a ticket.** An `srs:update` ticket adds `"ticket": "<n>"`: the FR page gains `Changed for #N — <change> [acceptance criteria: AC-2 replaced, AC-5 added]` in its Changes section, and the
  version's line ends `(#N)`. `changes` may be `{}` with a `change` to record one already applied. `spawn --amendment` reads these lines.
- **Where it lands.** The FR page (tables, heading, page title), the FR table of its version and of its feature, then one line in the version's "What changed"; nothing is appended.
- **Refused before any write** (exit 2): an unknown or duplicated FR id, a `pageId` or `versionPageId` that does not fit, an unlisted reference, an FR page that cannot take the change (written before
  the Complexity row existed, or edited by hand). A backend that cannot amend a page exits 5 and writes nothing.
- **Safe to repeat.** Nothing is written twice. A write that stops midway exits 6 with `applied`, `pending` and `before`: apply the same patch again to finish it, or a patch whose `changes` is that
  `before` to go back.
- **The spawned Story**: `followUps` names it; preview `sf srs resync-story --fr <id> --dry-run`, apply on accept. `spawn --amendment` files what changed.

## The `update-epic` patch

`{ "kind": "update-epic", "pageId": "<feature or version page>", "changes": { "scope": "…", "businessValue": "…" }, "change": "…", "ticket": "<n>" }` rewords the Scope or Business Value where it
stands and records one line (the version's "What changed", or the feature's Changes section). Exit 2, nothing written: an FR page, a page outside the SRS, a missing section.

## Silencing the intent hook

The `UserPromptSubmit` hook `scripts/srs-intent-hook.sh` pipes each prompt through `detect-eval-signals.sh --classify` and adds a `<system-reminder>` only for a `signal` in `ur`, `fr`, `ds`, `tc` or
`revision` with a `confidence` other than `low`; it acts on nothing. To silence it, in priority order:

1. Per shell: `export SF_DISABLE_SRS_HOOK=1`.
2. Per project: `tools.srs.intentDetectorEnabled = false` in `.saasfoundry.json` (the classifier still runs; the auto-fire is suppressed).
3. Full kill-switch: `tools.srs.enabled = false` (the skill's conversational flow too).

A malformed or missing manifest, or a backend with no `enabled` flag, all **fail open**: the hook fires.
