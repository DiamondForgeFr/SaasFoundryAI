import { describeNumberStyle } from '../../helpers/number-style-golden'

// The golden recording of number style (helpers/number-style-golden.ts). It runs workflow-cli.sh, github-pr-cli.sh and their jq programs:
// `npm run test:jq-compat` takes it.
describeNumberStyle(['merged guard', 'content, lines and facts', 'pull request commands'])
