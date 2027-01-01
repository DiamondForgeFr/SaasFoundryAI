import { readFileSync } from 'fs'
import path from 'path'

import { ciRulesBlockOf, withCiRulesBlock } from '../../../ci/agent-rules'

// Drift guard for tool skills whose in-repo dogfooding copy must stay
// byte-identical with the scaffolded template shipped to new projects.
// If a developer fixes a bug in one copy and forgets the other, new SaaSFoundryAI
// users inherit the old broken version — that's exactly the kind of silent
// regression that sparked the #135 refactor, so we fail loudly at commit time.
const PAIRS = [
  {
    name: 'sf-tool-github-projects CLI',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-tool-github-projects/github-projects-cli.sh'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh')
  },
  {
    name: 'sf-tool-github-projects SKILL.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-tool-github-projects/SKILL.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools/github-projects/SKILL.md')
  },
  {
    name: 'sf-workflow CLI',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/workflow-cli.sh'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow/workflow-cli.sh')
  },
  // The code-host script the pull request commands moved to (#1513): a copy that drifts would hand new projects another gate than this one
  {
    name: 'sf-workflow github-pr-cli.sh',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/github-pr-cli.sh'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow/github-pr-cli.sh')
  },
  // The rules of ticket creation (#1543): a copy that drifts would refuse, or let through, another ticket than this repository's does
  {
    name: 'sf-workflow ticket-rules.sh',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/ticket-rules.sh'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow/ticket-rules.sh')
  },
  // The ticket key grammar (#1575): the conformance spec runs the template, this repository runs its own copy
  {
    name: 'sf-workflow lib/ticket-key.sh',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/lib/ticket-key.sh'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow/lib/ticket-key.sh')
  },
  {
    name: 'sf-workflow ui-checklist.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/ui-checklist.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow/ui-checklist.md')
  },
  // The disclosed references of the workflow skill have no placeholder: byte-identical like the status documents (#1099).
  ...['delegation', 'ui-gate', 'pull-requests'].map((name) => ({
    name: `sf-workflow reference/${name}.md`,
    inRepo: path.resolve(__dirname, `../../../../.claude/skills/sf-workflow/reference/${name}.md`),
    scaffolded: path.resolve(__dirname, `../../../../scaffolds/skills-templates/workflow/reference/${name}.md`)
  })),
  // Note: sf-workflow/SKILL.md intentionally NOT in this drift set.
  // The scaffolded copy carries `{{WORKFLOW_NAME}}` / `{{TOOL}}` / `{{STATUSES_LIST}}`
  // placeholders that `workflow-skill.installer.ts` substitutes at project creation —
  // byte-identity would break those substitutions. Status files (`statuses/*.md`) have
  // no placeholders so they stay byte-identical.
  //
  // This repository runs the Solo preset (#1242), so its `statuses/` folder holds the five-status
  // documents that `sf workflow use solo` installs, which the template keeps under `statuses-solo/`.
  // The Team set (`statuses/` in the template) has no dogfood copy any more; the installer specs cover it.
  ...['1-backlog.md', '2-in-progress.md', '2a-ai-drafting.md', '2b-human-review.md', '2c-spawning.md', '3-ai-testing.md', '4-in-review.md', '5-done.md'].map((file) => ({
    name: `sf-workflow statuses/${file} (Solo)`,
    inRepo: path.resolve(__dirname, `../../../../.claude/skills/sf-workflow/statuses/${file}`),
    scaffolded: path.resolve(__dirname, `../../../../scaffolds/skills-templates/workflow/statuses-solo/${file}`)
  })),
  {
    name: 'sf-integration-rules SKILL.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-integration-rules/SKILL.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/core/sf-integration-rules/SKILL.md')
  },
  {
    name: 'sf-integration-rules backend.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-integration-rules/backend.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/core/sf-integration-rules/backend.md')
  },
  {
    name: 'sf-integration-rules frontend.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-integration-rules/frontend.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/core/sf-integration-rules/frontend.md')
  },
  {
    name: 'sf-integration-rules topology.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-integration-rules/topology.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/core/sf-integration-rules/topology.md')
  },
  {
    name: 'sf-srs SKILL.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/SKILL.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/SKILL.md')
  },
  ...['writing', 'spawning', 'freshness-eval', 'codebase-drafting', 'conversational-hook'].map((name) => ({
    name: `sf-srs reference/${name}.md`,
    inRepo: path.resolve(__dirname, `../../../../.claude/skills/sf-srs/reference/${name}.md`),
    scaffolded: path.resolve(__dirname, `../../../../scaffolds/skills-templates/sf-srs/reference/${name}.md`)
  })),
  {
    name: 'sf-srs srs-cli.sh',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/scripts/srs-cli.sh'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/scripts/srs-cli.sh')
  },
  {
    name: 'sf-srs detect-eval-signals.sh',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/scripts/detect-eval-signals.sh'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/scripts/detect-eval-signals.sh')
  },
  {
    name: 'sf-srs data/clustering-rules.json',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/data/clustering-rules.json'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/data/clustering-rules.json')
  },
  {
    name: 'sf-srs templates/pages/README.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/templates/pages/README.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/templates/pages/README.md')
  },
  {
    name: 'sf-srs templates/tickets/README.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/templates/tickets/README.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/templates/tickets/README.md')
  },
  {
    name: 'sf-srs templates/examples/example-epic.spec.json',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/templates/examples/example-epic.spec.json'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/templates/examples/example-epic.spec.json')
  },
  {
    name: 'sf-srs templates/examples/example-epic.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/templates/examples/example-epic.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/templates/examples/example-epic.md')
  },
  {
    name: 'sf-srs templates/tickets/examples/epic.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/templates/tickets/examples/epic.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/templates/tickets/examples/epic.md')
  },
  {
    name: 'sf-srs templates/tickets/examples/story.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/templates/tickets/examples/story.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/templates/tickets/examples/story.md')
  },
  {
    name: 'sf-srs templates/tickets/examples/task.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/templates/tickets/examples/task.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/templates/tickets/examples/task.md')
  },
  {
    name: 'sf-srs templates/tickets/examples/issue.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/skills/sf-srs/templates/tickets/examples/issue.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/skills-templates/sf-srs/templates/tickets/examples/issue.md')
  },
  {
    name: 'shared docs manifest-schema.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/docs/manifest-schema.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/docs/manifest-schema.md')
  },
  {
    name: 'shared docs github-labels.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/docs/github-labels.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/docs/github-labels.md')
  },
  {
    name: 'shared docs exit-codes.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/docs/exit-codes.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/docs/exit-codes.md')
  },
  {
    name: 'shared docs architecture-skills.md',
    inRepo: path.resolve(__dirname, '../../../../.claude/docs/architecture-skills.md'),
    scaffolded: path.resolve(__dirname, '../../../../scaffolds/docs/architecture-skills.md')
  }
]

describe('tool-skill drift guard', () => {
  for (const pair of PAIRS) {
    it(`${pair.name} — in-repo dogfood copy matches scaffolded template byte-for-byte`, () => {
      const a = readFileSync(pair.inRepo, 'utf8')
      const shipped = readFileSync(pair.scaffolded, 'utf8')
      // The block between the ci-rules markers follows the placement this repository records (#1507); agent-rules-docs.spec.ts pins it.
      const placed = ciRulesBlockOf(a)
      const b = placed === undefined ? shipped : withCiRulesBlock(shipped, placed)
      if (a !== b) {
        throw new Error(
          [
            `${pair.name} is out of sync.`,
            `  In-repo:    ${pair.inRepo}`,
            `  Scaffolded: ${pair.scaffolded}`,
            '',
            'Run the sync step so new projects inherit the same behaviour:',
            `  cp "${pair.inRepo}" "${pair.scaffolded}"`,
            ...(placed === undefined ? [] : ['Keep the block between the saasfoundry:ci-rules markers of the scaffolded file: it is the default one.'])
          ].join('\n')
        )
      }
      expect(a).toBe(b)
    })
  }
})
