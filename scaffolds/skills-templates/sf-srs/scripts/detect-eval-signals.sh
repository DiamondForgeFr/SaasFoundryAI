#!/bin/bash
# detect-eval-signals.sh — conversational eval hook helper (SUB-10 companion).
#
# The sf-srs skill reads this script (not SKILL.md prose) when it needs to decide
# whether a conversation turn carries a new SRS signal worth proposing via
# `srs-cli.sh apply-update`. The script ships two modes:
#
#   --rules         Emit the detection rules + patch shape as JSON on stdout.
#                   The agent loads this once per session and reasons against it.
#                   This is the deterministic source of truth — SKILL.md only
#                   points here.
#
#   --classify      Apply crude regex heuristics to a turn (text on stdin or as
#                   a single argument) and emit {signal, confidence, target}.
#                   Intended as a prefilter — the agent still has the final say,
#                   but a low-confidence classification saves a round of thought
#                   on trivial turns.
#
# Exit codes: 0 = clean output on stdout. 2 = bad input / unknown mode.
#
# The regex layer is intentionally conservative: false negatives (skip a real
# signal) are cheaper than false positives (interrupt the user on a trivial
# turn). Edit the rules JSON when the taxonomy shifts; edit the classifier
# regexes only to tighten or widen a single signal row.

set -euo pipefail

usage() {
  cat >&2 <<EOF
Usage: detect-eval-signals.sh [--rules | --classify [<text>]]

Modes:
  --rules                Emit detection rules + patch shape as JSON.
  --classify [<text>]    Classify a turn. Reads stdin if <text> omitted.

Output (classify): one JSON object
  {"signal":"ur|fr|ds|tc|revision|trivial|none","confidence":"low|medium","target":"..."}
EOF
}

emit_rules() {
  cat <<'JSON'
{
  "$schema": "https://raw.githubusercontent.com/DiamondForgeFr/SaasFoundryAI/master/schemas/detect-eval-signals-rules.schema.json",
  "description": "Detection heuristics + patch shape for the sf-srs conversational eval hook. SKILL.md points here; edit JSON, not prose.",
  "precondition": {
    "manifest_key": "tools.srs.enabled",
    "expected_value": true,
    "behavior_when_disabled": "Do nothing — the hook is dormant until the SRS module is installed."
  },
  "throttle": {
    "max_proposals_per_turn": 1,
    "dedup_window": "conversation-turn boundary (no persistent cache)"
  },
  "trivial_skip": [
    "pure tool invocations",
    "'ok' / 'thanks' / acknowledgements",
    "'read X' / 'show me Y' / 'what does this do'",
    "formatting nitpicks",
    "small bug reports already covered by an existing FR",
    "performance tweaks without observable user impact",
    "pure refactor requests"
  ],
  "signals": [
    {
      "id": "ur",
      "meaning": "Describes a user need / outcome",
      "target": "new UR on the Epic page",
      "patch_kind": "add-ur",
      "note": "For a feature the SRS already holds. A need no ticket or SRS page holds yet is an idea: propose no patch, open a spike first.",
      "example": "users should be able to log in with SSO",
      "regex_hints": [
        "(?i)\\busers? (should|need|want|must)\\b",
        "(?i)\\bas a [a-z ]+,? i (want|need)\\b",
        "(?i)\\bl'utilisateur (doit|veut|a besoin)\\b"
      ]
    },
    {
      "id": "fr",
      "meaning": "Defines a new feature or rule",
      "target": "new FR page under the Epic",
      "patch_kind": "add-fr",
      "note": "For a feature the SRS already holds. A new feature with no ticket is an idea: propose no patch, open a spike first.",
      "example": "we need a feature that lets admins export audit logs as CSV",
      "regex_hints": [
        "(?i)\\b(new feature|add a feature|feature that|functionality to)\\b",
        "(?i)\\b(allow|enable|support) [a-z]+ to\\b",
        "(?i)\\bon (doit|veut) (pouvoir|permettre)\\b"
      ]
    },
    {
      "id": "ds",
      "meaning": "Clarifies an implementation decision",
      "target": "new DS on the relevant FR page",
      "patch_kind": "add-ds",
      "example": "let's use BCrypt with cost factor 12 for password hashing",
      "regex_hints": [
        "(?i)\\b(let's use|we('ll| will) use|on va utiliser)\\b",
        "(?i)\\b(decision|choix technique|on part sur)\\b",
        "(?i)\\b(implemented? with|via|using) [A-Z][a-z]"
      ]
    },
    {
      "id": "tc",
      "meaning": "Adds an acceptance / test condition",
      "target": "new TC on the relevant FR page",
      "patch_kind": "add-tc",
      "example": "and a test that proves unicode passwords are accepted",
      "regex_hints": [
        "(?i)\\b(a test that|test case|we should test|assert that|il faut tester)\\b",
        "(?i)\\b(acceptance criteri(on|a)|given .* when .* then)\\b"
      ]
    },
    {
      "id": "revision",
      "meaning": "Reopens a previously closed decision",
      "target": "the existing FR, changed in place",
      "patch_kind": "update-fr",
      "note": "A change to an FR that exists (its description, acceptance criteria, priority…) is applied in place by update-fr: name the FR and the fields that change, never append an item. A revision of a UR, DS, TC or NFR cannot be edited in place yet: propose an appended item documenting the reversal (add-ds).",
      "example": "on reconsidère la règle : finalement on autorise les chiffres",
      "regex_hints": [
        "(?i)\\b(reconsider|revisit|on change d'avis|finalement on)\\b",
        "(?i)\\b(actually|in fact|scratch that)\\b"
      ]
    }
  ],
  "confirmation_flow": {
    "before_coding": true,
    "prompt_template": [
      "💡 Ce que tu viens de décrire ressemble à <UR / FR / DS / TC>. Proposition :",
      "  • <target page> — add <item id> : <narrative | title>",
      "  • (if TC)        steps : ...",
      "  • (if revision)  <FR id> — <field> : <old> → <new>   (shown by `apply-update --dry-run`)",
      "",
      "J'applique via `srs-cli.sh apply-update` ? [accept / edit / reject]"
    ],
    "branches": {
      "accept": "build patch JSON (see shape below) and run `.claude/skills/sf-srs/scripts/srs-cli.sh apply-update < patch.json` (or pipe via stdin). On exit 0, continue with the coding task.",
      "edit": "rework the proposed item text with the user, then re-confirm.",
      "reject": "drop the proposal and continue. Do NOT re-propose the same item in the same conversation."
    }
  },
  "patch_shape": {
    "kind": "add-ur | add-fr | add-ds | add-tc | add-nfr | update-fr | update-epic",
    "pageId": "<version page id for add-ur / add-fr / add-nfr, FR page id for add-ds / add-tc, feature or version page id for update-epic>; update-fr names its FR by `frId` and takes no pageId",
    "item": "UrItem | FrSpec | DsItem | TcItem | NfrItem — same shapes as src/builders/srs/types.ts; an FrSpec may carry `change`, the line its version's change list gains; update-fr takes `changes` instead of an item",
    "note": "optional free-text annotation appended as a paragraph (update-fr echoes it in the result and writes it nowhere)",
    "update_fr": "{ \"kind\": \"update-fr\", \"frId\": \"FR-AEX-014\", \"changes\": { \"description\": \"…\", \"acceptanceCriteria\": { \"add\": [\"…\"], \"remove\": [\"exact text\"] } }, \"change\": \"the line the version's change list gains\", \"versionPageId\": \"optional: the version that records it, for an FR of an earlier version\" }. `changes` may carry title, description, priority (P1 | P2 | P3), complexity, endpoint, requestBody, securityRationale, acceptanceCriteria and validationRules; a list takes the whole array (it replaces the list, order kept) or { add, remove, replace }: remove and replace address a criterion by exact text, or by id (\"AC-2\", from its own label, else its position). urRefs, dsRefs and tcRefs take ids (the whole array, or { add, remove }) that the feature's UR, DS or TC table lists, and those rows' Related FR follows; id and group are refused. Under an srs:update ticket add \"ticket\": \"<n>\": the change is recorded as `Changed for #N` on the FR page and on the version's line. Run `apply-update --dry-run` first, show the old → new plan, and apply only on accept.",
    "update_epic": "{ \"kind\": \"update-epic\", \"pageId\": \"<feature or version page id>\", \"changes\": { \"scope\": \"…\", \"businessValue\": \"…\" }, \"change\": \"the line recorded on the version's change list, or the feature's Changes section\", \"ticket\": \"optional: the srs:update ticket\" }. It rewords the Scope or Business Value of a feature or version where it stands; an FR page is refused."
  },
  "scope_limits_v1": {
    "add_only": "A new UR, DS, TC or NFR is appended to its table. Changing an existing UR, DS, TC or NFR in place is out of scope: propose an appended item documenting the change.",
    "update_fr": "Changing an existing FR is update-fr (#945): the FR page, its row in the version and feature FR tables and one line of the version's change list are amended in place and nothing is appended. Its references also update the Related FR cells of the feature's UR, DS and TC tables (#1056). The Story already spawned from the FR is re-synced apart (#1057): the result's `followUps` names it and `sf srs resync-story --fr <id> --dry-run` previews what it would change, applied on accept; under an srs:update ticket `spawn --amendment` files the Story that says what changed. A backend that cannot amend a page exits 5 and writes nothing.",
    "append_placement": "add-ur / add-ds / add-tc / add-nfr go to their table on the feature page, with the version of the target page (#917). Only when the page is not part of the SRS or the table is missing are they appended under an 'Added …' heading; the result's `placed` says which, and `notPlaced` says why.",
    "add_fr": "Creates the FR page under the target version, then adds its row to the version's FR table, a line to its 'What changed in this version' (the FrSpec's `change`, or 'Adds <id> — <title>'), and its rows to the feature's tables."
  },
  "dogfood_checklist": "After any change to the rules, run a short manual session: drop 5 utterances (one per signal row + one trivial control) and confirm the hook fires exactly on the four signals and skips the trivial one."
}
JSON
}

classify_text() {
  local text="$1"
  local lowered
  lowered=$(echo "$text" | tr '[:upper:]' '[:lower:]')

  # Trivial short-circuit — common acknowledgements and noise.
  # Fail-closed so an empty / ack turn does not fire a proposal.
  if [[ -z "${text//[[:space:]]/}" ]]; then
    echo '{"signal":"none","confidence":"medium","target":"empty turn"}'
    return 0
  fi
  if [[ "$lowered" =~ ^(ok|okay|thanks?|ok[[:space:]]+thanks?|thx|merci|ty|yes|no|yep|nope|got[[:space:]]+it|sounds[[:space:]]+good|lgtm)[[:punct:][:space:]]*$ ]]; then
    echo '{"signal":"trivial","confidence":"medium","target":"acknowledgement"}'
    return 0
  fi
  if [[ "$lowered" =~ ^(read |show me |what does |explain |describe |montre-moi |montre moi |explique |peux-tu |peux tu |qu\'est-ce que |qu\ est-ce que ) ]]; then
    echo '{"signal":"trivial","confidence":"low","target":"read-only request"}'
    return 0
  fi

  # TC wins over FR when both match — explicit acceptance criteria are rarer
  # and more specific than a general feature ask.
  if [[ "$lowered" =~ (a\ test\ that|test\ case|we\ should\ test|assert\ that|il\ faut\ tester|acceptance\ criteri(on|a)|given.*when.*then) ]]; then
    echo '{"signal":"tc","confidence":"medium","target":"new TC on the relevant FR page"}'
    return 0
  fi

  # DS — "let's use X", "we'll use X", technical choice language.
  if [[ "$lowered" =~ (let\'s\ use|we\'ll\ use|we\ will\ use|on\ va\ utiliser|on\ part\ sur|implemented\ with|implemented\ via|decision:) ]]; then
    echo '{"signal":"ds","confidence":"medium","target":"new DS on the relevant FR page"}'
    return 0
  fi

  # FR — feature/rule language. Checked BEFORE revision so a "actually, can we
  # also add feature X" mid-task pivot is not swallowed by the revision marker.
  if [[ "$lowered" =~ (new\ feature|add\ a\ feature|feature\ that|functionality\ to|allow\ .*\ to|enable\ .*\ to|support\ .*\ to|on\ doit\ pouvoir|on\ veut\ permettre|il\ faut\ une\ fonctionnalité|fonctionnalité\ pour) ]]; then
    echo '{"signal":"fr","confidence":"medium","target":"new FR page under the Epic"}'
    return 0
  fi

  # UR — user-need language. `as an? <role> i (want|need)` covers both "as a
  # user I want" and "as an admin I want".
  if [[ "$lowered" =~ (users?\ (should|need|want|must)|as\ an?\ [a-z\ ]+\ i\ (want|need)|l\'utilisateur\ (doit|veut|a\ besoin)) ]]; then
    echo '{"signal":"ur","confidence":"medium","target":"new UR on the Epic page"}'
    return 0
  fi

  # Revision markers — reopening a closed decision. Checked LAST so that
  # explicit FR / UR / DS / TC content in the same turn wins.
  if [[ "$lowered" =~ (reconsider|revisit|on\ change\ d\'avis|finalement\ on|actually|in\ fact|scratch\ that) ]]; then
    echo '{"signal":"revision","confidence":"low","target":"FR revision (update-fr); a UR / DS / TC revision stays add-only"}'
    return 0
  fi

  echo '{"signal":"none","confidence":"low","target":"no matching heuristic — agent may still judge manually"}'
}

MODE=${1:---rules}
shift || true

case "$MODE" in
  --rules)
    emit_rules
    ;;
  --classify)
    if [[ $# -gt 0 ]]; then
      classify_text "$*"
    else
      TEXT=$(cat)
      classify_text "$TEXT"
    fi
    ;;
  -h|--help)
    usage
    ;;
  *)
    usage
    exit 2
    ;;
esac
