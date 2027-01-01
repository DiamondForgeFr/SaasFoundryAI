import { describeNumberStyle } from '../../helpers/number-style-golden'

// The golden recording of number style (helpers/number-style-golden.ts). It runs workflow-cli.sh, github-projects-cli.sh and their jq programs:
// `npm run test:jq-compat` takes it.
describeNumberStyle(['review and merge syncs', 'board and creation'])
