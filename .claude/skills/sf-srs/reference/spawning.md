# Spawning: details

Read from `SKILL.md`, "Spawn tickets from a version", when a run goes beyond the everyday spawn.

## Reading a dry run

`--dry-run` writes nothing and prints one line per FR:

- `FR-X: new`: the run creates its Story. Only these appear in the `•` list.
- `FR-X: exists #929, skipped`: a ticket spawn reuses. `(closed)` stays closed; `ignored #1028 (closed as not planned)` is a duplicate a cleanup closed; `(linked under the delivery parent)` is a
  parentless Story that joins the Epic instead of being created again.
- `FR-X: blocked — …`: the run exits 10, a dry run included, before the milestone or any ticket is touched: two tickets for one page, a title that names the FR id without owning its page, or a match
  under another parent. Spawn never reparents implicitly: let the user decide. An FR id a Story only cites in its body is a cross-reference, not a match.

## The Epic of a re-run

Without `--ticket`, the open `sf-epic` a previous run created is adopted: spawn recognises it by the version page link in the Epic body, then by its `<feature> - <version>` title. An Epic it cannot
recognise (made by hand) blocks the run and is named: pass `--ticket <n>` if it is the version's Epic. `transition-drafting <N> spawning` passes `--drafting-ticket <N>`; the Epic body says
`Drafted in #N`. An existing Epic keeps its milestone: it may span several releases.

## The Story of an amendment

An `srs:update` ticket amends FRs that already have a Story. `transition-drafting <N> spawning --epic <feature> [--version <v>] [--fr <FR-A,FR-B>] [--milestone <release>]` (`--dry-run` first;
`--reconciliation-plan` and `--bypass-reason` are refused) files one Story, `SRS amendment #N — FR-A, FR-B (+k)`, from the `Changed for #N` lines of the FR pages, opening with
`<!-- sf-srs-amendment: #N -->`.

- **Parent:** the Epic of the version that records the change: `--version`, else the one whose "What changed" has a line ending `(#N)`, else the version of the amended FRs (several: exit 2). A Done
  Epic, `--ticket` one included, is never reopened (exit 10): pass `--ticket <open epic>`, or record the change on a later version. No Epic yet: exit 10, spawn the version first.
- **Re-run:** reuses the Story with the marker (two: exit 10) if a maintainer wrote it or the board or an Epic holds it; others are named and ignored. It names an FR amended after it (by hand, #1057).
  An `--fr` with no `Changed for #N` line: exit 2.
- **Reads:** the version pages' `(#N)` lines name the FRs to read, else every FR page. A Scope-only `update-epic` leaves no FR: no Story.

## Cleaning up a duplicate

Detach a duplicate Story from the Epic so the Epic can reach Done, then close it as not planned so every later spawn ignores it, without a raw API call:

```bash
.claude/skills/sf-workflow/workflow-cli.sh unlink-subtask <epic> <duplicate>
gh issue close <duplicate> --reason "not planned"
```

`unlink-subtask` refuses a child that belongs to another parent and does nothing for one that has none.

## Evidence-first reconciliation

When an approved SRS version may overlap existing work, the drafting transition requires `--reconciliation-plan`. Reuse itself does not wait for a plan; the plan adds the evidence that lets `spawn`
skip an FR as delivered or superseded. Build a versioned JSON plan that exactly covers every selected FR, with verified evidence from the board, the SRS and the implementation (source, tests or docs),
each FR classified `delivered`, `partial`, `missing` or `superseded`:

```json
{
  "version": 1,
  "sources": {
    "board": { "status": "verified", "evidence": ["Epic #42 and its children inspected"] },
    "srs": { "status": "verified", "evidence": ["Approved version page and FR links read"] },
    "implementation": { "status": "verified", "evidence": ["Source, tests and docs audited"] }
  },
  "requirements": [
    { "frId": "FR-AUTH-001", "classification": "delivered", "evidence": ["Delivered by #18; auth.spec.ts"] },
    { "frId": "FR-AUTH-002", "classification": "missing", "evidence": ["No ticket or implementation"] }
  ]
}
```

Preview with `transition-drafting 42 spawning --epic <feature> --version <v> --reconciliation-plan <path> --dry-run`, then rerun it without `--dry-run`.

The preflight runs before the version Epic exists: a matching ticket with no parent is reused and linked under the Epic, one that belongs to another parent blocks the run, and when every FR is
delivered or superseded no Epic is created. It fails before any mutation when a source is unavailable, coverage is incomplete, an FR id conflicts with its canonical page, or several tickets match. If
a create response is interrupted, retry the same command: the spawner recovers the exact ticket and links it only when it is truly orphaned.

## Failure modes

The milestone is ensured before any ticket exists, so a backend problem leaves an untouched board. An assignment that fails after the tickets exist exits 9 and reports which ones joined.
