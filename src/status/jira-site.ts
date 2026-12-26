/**
 * The `Project URL` lines the instructions of a Jira project still hold (#1577). The workflow section generated before that ticket named the board by its
 * URL, which for Jira is the site. The section is only read here: the file is the project's, and the line itself is never kept, only where it is.
 */
import fs from 'fs'
import path from 'path'

import { MAX_FILE_BYTES } from '../harness/codex-instruction-size'
import { WORKFLOW_SECTION_MARKER } from '../installers/workflow-skill.installer'

export interface JiraSiteLine {
  /** The instruction file, relative to the project root. */
  file: string
  line: number
}

/** AGENTS.md, and the CLAUDE.md of a project that predates #937: where the installer writes the section. */
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md']
const PROJECT_URL_LINE = /^\s*(?:[-*+]\s+)?\**Project URL\**\s*:/i

/** `asWritten` gives the text a file is about to have, for a dry run. */
export function findJiraSiteLines(projectRoot: string, appDirs: string[], asWritten: (file: string, text: string) => string = (_file, text) => text): JiraSiteLine[] {
  const found: JiraSiteLine[] = []
  for (const dir of ['', ...appDirs]) {
    for (const name of INSTRUCTION_FILES) {
      const file = path.posix.join(dir.split(path.sep).join('/'), name)
      let inSection = false
      asWritten(file, textOf(path.join(projectRoot, file)))
        .split(/\r?\n/)
        .forEach((text, index) => {
          if (text.startsWith('## ')) inSection = text.startsWith(WORKFLOW_SECTION_MARKER)
          else if (inSection && PROJECT_URL_LINE.test(text)) found.push({ file, line: index + 1 })
        })
    }
  }
  return found
}

function textOf(file: string): string {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fs.readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}
