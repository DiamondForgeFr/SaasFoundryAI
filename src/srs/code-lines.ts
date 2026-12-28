// Which lines of the body of a Story are code: a line of dashes, a `## ` or the sync marker in a block of code is a quotation (#1003, #1579).

/** Told each line of a body in turn, says whether it is code, the fences included. */
export type CodeLines = (line: string) => boolean

interface Fence {
  char: string
  length: number
}

const fenceOf = (line: string): (Fence & { rest: string }) | undefined => {
  const found = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  return found ? { char: found[1][0], length: found[1].length, rest: found[2] } : undefined
}
const opens = (fence: ReturnType<typeof fenceOf>): boolean => fence !== undefined && !(fence.char === '`' && fence.rest.includes('`'))
const closes = (fence: ReturnType<typeof fenceOf>, open: Fence): boolean => fence !== undefined && fence.char === open.char && fence.length >= open.length && fence.rest.trim() === ''

/**
 * For a tool that gives every text back as it was, GitHub. A fence that opens behind a list marker is not seen. It stays so: the hashes of the
 * Stories that exist were made with it.
 */
export function plainCodeLines(): CodeLines {
  let open: Fence | undefined
  return (line) => {
    const fence = fenceOf(line)
    if (open) {
      if (closes(fence, open)) open = undefined
      return true
    }
    if (opens(fence)) open = fence
    return open !== undefined
  }
}

const indentOf = (text: string): number => /^ */.exec(text)![0].length
const DEEPEST_LIST = 6

/**
 * For a tool that gives a text back in a form of its own, where a fence also opens behind the marker of an item (`1. ```bash`). It reads
 * lists as `adf_scan` of the Jira adapter does (lib/adf.jq), and the two change together: jira-adf.spec.ts compares them. A block of code
 * ends with the item that holds it, closed or not. A quote needs nothing: each of its lines starts with `>`, so none is a section or a marker.
 */
export function nestedCodeLines(): CodeLines {
  /** The items the line is in, from the outside, each as the column its text starts at. */
  let within: number[] = []
  let open: Fence | undefined
  return (line) => {
    let rest = line
    let kept = 0
    for (const column of within) {
      const indent = indentOf(rest)
      if (rest.trim() !== '' && indent < Math.min(column, 4)) break
      rest = rest.slice(Math.min(column, indent))
      kept++
    }
    if (kept < within.length) {
      within = within.slice(0, kept)
      open = undefined
    }
    if (open) {
      if (closes(fenceOf(rest), open)) open = undefined
      return true
    }
    while (within.length < DEEPEST_LIST) {
      const item = /^( {0,3}(?:[-*+]|\d{1,9}\.))( .*|)$/.exec(rest)
      if (!item) break
      const spaces = indentOf(item[2])
      const column = item[1].length + (item[2].trim() === '' || spaces > 4 ? 1 : spaces)
      within.push(column)
      rest = rest.slice(column)
    }
    const fence = fenceOf(rest)
    if (opens(fence)) open = fence
    return open !== undefined
  }
}
