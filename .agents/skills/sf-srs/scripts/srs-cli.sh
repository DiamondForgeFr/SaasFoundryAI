#!/usr/bin/env bash
# sf-srs orchestrator — single entrypoint for every skill that hands off to SRS work.
# Body grows as sibling SUBs under #174 land ; this revision implements
# `help`, `validate`, `browse`, `draft`, `write`, `spawn`.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
Usage: srs-cli.sh <action> [args...]

Actions:
  help                              Print this message
  validate [manifest]               Smoke-test the configured backend via adapter.init()
  validate --spec <path>            Check a DraftCandidate spec offline, as write does before any page
  browse --parent <id> [--manifest] List direct children of a parent page (JSON)
  draft --from notion-pages --ids <id1,id2,...> [--manifest]
                                    Fetch pages from the backend as RawContent (JSON).
                                    The skill then drafts Epic/FR specs conversationally
                                    and hands them back via `write`.
  draft --from codebase [--path <dir>] [--manifest]
                                    Scan the local codebase and emit structured
                                    findings (JSON). The skill then drafts Epic/FR
                                    specs conversationally from the findings and
                                    hands them back via `write`. Scanners plug in
                                    via sibling SUBs under #173 (13.2 + 13.3).
  write  --spec <path> [--manifest] [--no-clear-pending]
                                    Apply a DraftCandidate[] spec file : creates Epic /
                                    FR pages through the adapter and clears the
                                    `tools.srs.pendingIngestion` flag on success.
  spawn  --epic <page-url-or-id> [--ticket <n>] [--version <title-url-or-id>] [--milestone <name>] [--reconciliation-plan <path>] [--dry-run] [--manifest] [--bypass-reason <text>]
         --epic <page-url-or-id> --amendment --drafting-ticket <n> [--fr <FR-A,FR-B>] [--version <title-url-or-id>] [--milestone <name>] [--ticket <open epic>] [--dry-run]
  normalize [--feature <url-or-id>] [--version-name <name>] [--apply] [--manifest] [--root-page <id>]
                                    Give an unversioned feature a version page and
                                    MOVE its FR pages under it (ids and URLs survive).
                                    Dry-run by default; --apply is required to write.
                                    Enumerate FR page children of a drafted Epic and
                                    create a Story sub-ticket per FR under the parent
                                    ticket. Each child is created as a GitHub
                                    sub-issue tagged `srs:new`; board placement
                                    follows the project's default automation.
                                    `--reconciliation-plan` verifies board, SRS,
                                    and implementation evidence before mutation,
                                    then reuses exact canonical FR tickets.
                                    `--dry-run` previews without writing.
                                    `--amendment` (with --drafting-ticket) files the
                                    ONE Story of an srs:update ticket, under the Epic
                                    of the version that records the change, from the
                                    `Changed for #N` lines of the FR pages; `--fr`
                                    narrows it. No plan; a Done Epic is never reopened.
  apply-update [--patch <path>] [--dry-run] [--manifest]
                                    Apply a conversational eval-hook patch to the
                                    configured backend: add-ur / add-fr / add-ds /
                                    add-tc / add-nfr add an item where `write` would
                                    have put it; update-fr changes an existing FR in
                                    place (its page, its row in the version and
                                    feature FR tables, one change line and, for its
                                    references, the feature's UR / DS / TC rows); update-epic
                                    rewords the Scope / Business Value of a feature
                                    or version. Both take `ticket` (an srs:update
                                    ticket: the change is recorded for it). --dry-run
                                    (update-fr, update-epic) prints the old → new plan
                                    and writes nothing. Reads patch JSON from stdin when
                                    --patch is omitted. Used by the `sf-srs` eval
                                    hook after user accepts the proposed diff — see
                                    SKILL.md.
  resync-story --fr <FR-ID> [--page <fr-page-id>] [--ticket <n>] [--dry-run] [--manifest]
                                    Bring the Story spawned from an amended FR back in line
                                    with the FR page. A Story in the first status of the
                                    workflow has the sections the SRS wrote rewritten (what
                                    the developer wrote is held and quoted in a comment);
                                    any other open Story only gets a comment. Every change
                                    is recorded in a comment first. --dry-run writes nothing.
  eval  [--path <dir>] [--root-page <id>] [--threshold <pct>] [--json] [--manifest]
                                    Score SRS freshness vs. codebase (batch).
                                    Lists FR pages under the configured root,
                                    runs the scanners, and reports drift
                                    findings (FR pages with no matching code,
                                    code areas with no FR, untested FRs).
                                    Exit 0 when overall score >= threshold,
                                    1 otherwise. --json emits the structured
                                    report for CI consumption.

Common options :
  --manifest <path>                 Manifest file to read (default: .saasfoundry.json)

Exit codes (shared contract) :
  0 success · 2 bad input · 3 missing backend · 4 unknown backend · 5 runtime ·
  6 write partial (rollbackHint) · 7 write ok but pendingIngestion clear failed

Dispatch reads `tools.srs.backend` from `.saasfoundry.json` and routes through
the matching SrsAdapter. See .claude/skills/sf-srs/SKILL.md for the contract.
EOF
}

# Directories that may hold the dispatch library, nearest first.
#
# Two ancestries are searched, because neither alone is sufficient: the skill can
# be invoked from anywhere (so SCRIPT_DIR anchors it to the project it was
# installed into), and a monorepo puts node_modules above the working directory
# (so PWD's ancestors matter too).
candidate_roots() {
  local dir
  for dir in "$SCRIPT_DIR" "$PWD"; do
    while [[ "$dir" != "/" && -n "$dir" ]]; do
      echo "$dir"
      dir="$(dirname "$dir")"
    done
  done
}

# The real path of a file, following every symlink (bash 3.2 has no portable `readlink -f`).
real_path() {
  node -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "$1" 2>/dev/null
}

# A directory holding this CLI's package — `sf` on PATH may be Salesforce's CLI instead.
is_cli_package() {
  [[ -f "$1/package.json" ]] && grep -q '"name": *"saasfoundryai-cli"' "$1/package.json"
}

# Package roots of a global install (`npm i -g saasfoundryai-cli`, the README's path), without
# running anything but node: the package behind `saasfoundryai` or `sf` on PATH
# (<pkg>/bin/sf.js, through npm's symlink), then npm's global folder next to the node on
# PATH, then under NPM_CONFIG_PREFIX. The upward walk alone never found a global install (#835).
global_package_roots() {
  local cmd target pkg node_path
  for cmd in saasfoundryai sf; do
    target="$(command -v "$cmd" 2>/dev/null)" || continue
    target="$(real_path "$target")" || continue
    pkg="$(dirname "$(dirname "$target")")"
    if is_cli_package "$pkg"; then echo "$pkg"; fi
  done
  if node_path="$(command -v node 2>/dev/null)"; then
    pkg="$(dirname "$(dirname "$node_path")")/lib/node_modules/saasfoundryai-cli"
    if is_cli_package "$pkg"; then echo "$pkg"; fi
  fi
  if [[ -n "${NPM_CONFIG_PREFIX:-}" ]]; then
    pkg="$NPM_CONFIG_PREFIX/lib/node_modules/saasfoundryai-cli"
    if is_cli_package "$pkg"; then echo "$pkg"; fi
  fi
}

# Resolve the entrypoint for an action across the three real layouts:
#
#   dist/srs/bin/<bin>.js                              this checkout, built
#   src/srs/bin/<bin>.ts                               this checkout, via tsx
#   node_modules/saasfoundryai-cli/dist/srs/bin/*.js   a generated project
#
# The last one is the layout every user has and the one this resolver used to
# ignore entirely, which made the skill's documented entrypoint fail in every
# generated project while working perfectly in the only place we ever ran it.
#
# Prints "<mode>:<path>" — mode `node` runs the JS directly, mode `tsx` runs the
# TS source from the checkout root.
resolve_entrypoint() {
  local bin="$1" dir
  while read -r dir; do
    if [[ -f "$dir/dist/srs/bin/$bin.js" ]]; then
      echo "node:$dir/dist/srs/bin/$bin.js"
      return 0
    fi
    if [[ -f "$dir/src/srs/bin/$bin.ts" ]]; then
      echo "tsx:$dir"
      return 0
    fi
    if [[ -f "$dir/node_modules/saasfoundryai-cli/dist/srs/bin/$bin.js" ]]; then
      echo "node:$dir/node_modules/saasfoundryai-cli/dist/srs/bin/$bin.js"
      return 0
    fi
    dir=""
  done < <(candidate_roots)
  while read -r dir; do
    if [[ -n "$dir" && -f "$dir/dist/srs/bin/$bin.js" ]]; then
      echo "node:$dir/dist/srs/bin/$bin.js"
      return 0
    fi
  done < <(global_package_roots)
  return 1
}

# Run an entrypoint. $1 = bin basename (no extension), $2+ = forwarded args.
run_bin() {
  local bin="$1"
  shift
  local resolved
  if ! resolved="$(resolve_entrypoint "$bin")"; then
    echo "sf-srs $bin: could not locate the SRS dispatch library." >&2
    echo "  Searched, from this script and from the working directory upwards:" >&2
    echo "    dist/srs/bin/$bin.js" >&2
    echo "    src/srs/bin/$bin.ts" >&2
    echo "    node_modules/saasfoundryai-cli/dist/srs/bin/$bin.js" >&2
    echo "  Then a global install: saasfoundryai or sf on PATH, <node prefix>/lib/node_modules/saasfoundryai-cli, \$NPM_CONFIG_PREFIX." >&2
    echo "  In a project: install the CLI (npm i -D saasfoundryai-cli), or globally (npm i -g saasfoundryai-cli)." >&2
    echo "  In the SaaSFoundryAI checkout: run npm run build." >&2
    echo "  Or use the CLI directly: sf srs $bin" >&2
    exit 1
  fi

  local mode="${resolved%%:*}"
  local target="${resolved#*:}"

  if [[ "$mode" == "node" ]]; then
    node "$target" "$@"
    return
  fi

  if ! command -v npx >/dev/null 2>&1; then
    echo "sf-srs $bin: node and npx must be on PATH to run the TS entrypoint." >&2
    exit 1
  fi
  if ! (cd "$target" && npx --no-install tsx --version >/dev/null 2>&1); then
    echo "sf-srs $bin: tsx is not installed in $target — run 'npm install' there, or 'npm run build' to use the dist/ entrypoint." >&2
    exit 1
  fi
  (cd "$target" && npx --no-install tsx "src/srs/bin/$bin.ts" "$@")
}

run_validate() { run_bin validate ${1+"$@"}; }

run_browse() { run_bin browse-tree "$@"; }

run_write() { run_bin write-srs "$@"; }

run_spawn() { run_bin spawn "$@"; }

run_normalize() { run_bin normalize "$@"; }

run_apply_update() { run_bin apply-srs-update "$@"; }

run_resync_story() { run_bin resync-story "$@"; }

run_eval() { run_bin eval-srs "$@"; }

run_draft() {
  # `--from <source>` selects which drafter to invoke ; default = notion-pages.
  local source="notion-pages"
  local forwarded=()
  while (( "$#" )); do
    case "$1" in
      --from) source="${2:?--from requires a value}"; shift 2 ;;
      --from=*) source="${1#--from=}"; shift ;;
      *) forwarded+=("$1"); shift ;;
    esac
  done
  case "$source" in
    notion-pages) run_bin draft-from-notion-pages ${forwarded[@]+"${forwarded[@]}"} ;;
    codebase) run_bin draft-from-codebase ${forwarded[@]+"${forwarded[@]}"} ;;
    *)
      echo "sf-srs draft: unknown --from value '$source' (expected: notion-pages | codebase)." >&2
      exit 1
      ;;
  esac
}

ACTION="${1:-help}"
shift || true

case "$ACTION" in
  help|-h|--help) usage ;;
  validate) run_validate "$@" ;;
  browse) run_browse "$@" ;;
  draft) run_draft "$@" ;;
  write) run_write "$@" ;;
  spawn) run_spawn "$@" ;;
  normalize) run_normalize "$@" ;;
  apply-update) run_apply_update "$@" ;;
  resync-story) run_resync_story "$@" ;;
  eval) run_eval "$@" ;;
  *)
    echo "sf-srs: unknown action '$ACTION'" >&2
    usage
    exit 1
    ;;
esac
