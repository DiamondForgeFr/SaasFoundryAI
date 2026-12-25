import { describeParity, type Difference } from '../../helpers/ticket-style-parity'

const LINKED = 'an issue that GitHub links is no ticket'
const notLinked = (why: string): Difference => ({ why, has: ['\nexit 2\n', 'links no ticket, since GitHub knows none of this project', 'no ticket changed'], hasNot: ['[calls]'] })
const notReady: Difference = { why: LINKED, has: ['\nexit 1\n', "follows ticket PROJ-43's configured branch naming"], hasNot: ['gh pr ready'] }
const notPresent: Difference = { why: LINKED, has: ['\nexit 1\n', 'PROJ-42 has no merged pull request'] }

// Runs workflow-cli.sh, github-pr-cli.sh and their jq programs (helpers/ticket-style-parity.ts): `npm run test:jq-compat` takes it.
describeParity(['guard edges'], {
  'edge, ready-pr, resolved by closing reference': notReady,
  'edge, ready-pr, closing reference of another repository': notReady,
  'tie, work-present, resolved by closing reference': notPresent,
  'tie, work-present, closing reference of another repository': notPresent,
  'sync merge, only closing reference of elsewhere': { why: LINKED, has: ['\nexit 2\n', 'no verified closing association to ticket PROJ-42'], hasNot: ['tool '] },
  'sync review, only closing reference of elsewhere': notLinked(LINKED),
  'sync review, tie, only a closing reference of another ticket': notLinked(LINKED),
  'sync review, tie, resolves line with a summary on the default branch': notLinked('the body is read on the default branch too, and the refusal shows the line it needs'),
  'sync review, rc into develop': notLinked('the body is read on the default branch too, and it holds no Resolves line'),
  'edge, bundled, parent number as text': { why: 'a parent is a key, so its text is what the board gives', has: ['\nexit 0\n', 'tool get-issue-type PROJ-7', 'tool update-status PROJ-42 Done'] },
  'edge, status event of 042': { why: 'a key has no leading zero', has: ['\nexit 2\n', 'PROJ-042 is not a ticket of this project'], hasNot: ['[calls]'] },
  'edge, status event of #42': { why: 'what a message puts before a ticket is nothing, so this is the ticket itself', has: ['cli agents outcome status-event PROJ-42 In progress'] }
})
