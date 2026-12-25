import { describeNumberStyle } from '../../helpers/number-style-golden'

// The golden recording of number style (helpers/number-style-golden.ts). It runs workflow-cli.sh and its jq programs: `npm run test:jq-compat` takes it.
describeNumberStyle(['status commands', 'label and hierarchy guards', 'pushed-commits guard', 'pull request guards'])
