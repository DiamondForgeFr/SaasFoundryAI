import { describeParity } from '../../helpers/ticket-style-parity'

// Runs workflow-cli.sh and its jq programs (helpers/ticket-style-parity.ts): `npm run test:jq-compat` takes it.
describeParity(['status commands', 'label and hierarchy guards', 'pushed-commits guard', 'pull request guards'], {
  'PR guard, resolved by closing reference': {
    why: 'an issue that GitHub links is no ticket',
    has: ['\nexit 2\n', '✗ Ticket PROJ-42 has no open PR'],
    hasNot: ['tool update-status']
  }
})
