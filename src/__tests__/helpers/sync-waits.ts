/** What SF_WORKFLOW_SYNC_WAITS asks for, and the seconds that are waited (#1582): workflow-cli.sh and the Jira adapter read it by the same rule. */
export const WAITS: [string, string][] = [
  ['', '1 2 4'],
  ['   ', '1 2 4'],
  ['3', '3'],
  [' 0  10 ', '0 10'],
  ['1 1 1', '1 1 1'],
  ['1 1 1 1', '1 2 4'],
  ['11', '1 2 4'],
  ['600', '1 2 4'],
  ['1 -1', '1 2 4'],
  ['1; ls', '1 2 4']
]
