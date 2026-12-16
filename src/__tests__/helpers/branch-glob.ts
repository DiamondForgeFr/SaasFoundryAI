/**
 * Whether a branch is matched by a glob of a workflow's `branches` filter, as GitHub reads one: `*` matches any run of
 * characters but `/`, `**` matches any run of characters, and a backslash makes the next character literal. The
 * wildcards `?`, `+` and `[]` that GitHub also reads are left out: the globs of the lines never use them unescaped.
 */
export function matchesBranchGlob(glob: string, branch: string): boolean {
  let source = ''
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]
    if (char === '\\') {
      source += (glob[++index] ?? '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    } else if (char === '*' && glob[index + 1] === '*') {
      source += '.*'
      index++
    } else if (char === '*') {
      source += '[^/]*'
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    }
  }
  return new RegExp(`^${source}$`).test(branch)
}
