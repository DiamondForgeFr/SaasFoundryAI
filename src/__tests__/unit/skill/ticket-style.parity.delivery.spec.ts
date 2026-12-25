import { describeParity } from '../../helpers/ticket-style-parity'

const NOT_LINKED = ['\nexit 2\n', 'links no ticket, since GitHub knows none of this project', 'no ticket changed']

// Runs workflow-cli.sh, github-pr-cli.sh and their jq programs (helpers/ticket-style-parity.ts): `npm run test:jq-compat` takes it.
describeParity(['merged guard', 'content, lines and facts', 'pull request commands', 'review and merge syncs'], {
  'create-pr, unknown issue': { why: 'the title comes from the board: GitHub is not asked for an issue', has: ['\nexit 0\n', 'gh pr create --title [PROJ-42] Delivery '], hasNot: ['gh issue'] },
  'pr script, create-pr called directly': { why: 'the script does not read the board, so it needs --title', has: ['\nexit 2\n', '--title "<title>"'], hasNot: ['[calls]'] },
  'pr script, local-ci-gate bad ticket': { why: 'the scenario writes the ticket as a message does, which in key style is the ticket', has: ['no open PR for ticket PROJ-42'] },
  'sync review, no closing association': { why: 'the body is read on the default branch too', has: NOT_LINKED, hasNot: ['[calls]'] },
  'sync review, closing reference of another repository': { why: 'an issue that GitHub links is no ticket', has: NOT_LINKED, hasNot: ['[calls]'] },
  'sync review, two tickets on the default branch': {
    why: 'the second ticket is a closing reference, and only the first is in the body',
    has: ['\nexit 0\n', 'tool update-status PROJ-42 In review'],
    hasNot: ['43']
  },
  'sync merge, default branch closing references': {
    why: 'the second ticket is a closing reference, and only the first is in the body',
    has: ['\nexit 0\n', 'tool update-status PROJ-42 Done'],
    hasNot: ['43']
  }
})
