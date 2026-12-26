/**
 * Where a Jira project still holds the address of its site (#1577). The workflow section generated before that ticket named the board by its URL, which for
 * Jira is the site. The files are only read here: they are the project's, and a line itself is never kept, only where it is.
 */
import fs from 'fs'
import path from 'path'

import { MAX_FILE_BYTES } from '../harness/codex-instruction-size'
import { WORKFLOW_SECTION_MARKER } from '../installers/workflow-skill.installer'
import { parseManifestText } from '../manifest-text'
import { boardUrlOf, siteHostPattern } from '../workflow/jira-url'

export interface JiraSiteLine {
  /** The file, relative to the project root. */
  file: string
  line: number
}

export interface JiraSiteSearch {
  /** The old URLs, while a manifest still held them: a line that holds the host of one is found wherever it is. */
  sites?: string[]
  /** The text a file is about to have, for a dry run. */
  asWritten?: (file: string, text: string) => string
}

/** AGENTS.md, and the CLAUDE.md of a project that predates #937: where the installer writes the section. */
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md']
const PROJECT_URL_LINE = /^\s*(?:[-*+]\s+)?\**Project URL\**\s*:/i

const posixIn = (dir: string, name: string): string => path.posix.join(dir.split(path.sep).join('/'), name)

/** The `Project URL` lines of the workflow section and, when the old URLs are known, every line of the instructions and of README.md that holds their host. */
export function findJiraSiteLines(projectRoot: string, appDirs: string[], { sites = [], asWritten = (_file, text) => text }: JiraSiteSearch = {}): JiraSiteLine[] {
  const hosts = sites.map(siteHostPattern).filter((pattern) => pattern !== undefined)
  const found: JiraSiteLine[] = []
  for (const dir of ['', ...appDirs]) {
    for (const name of [...INSTRUCTION_FILES, 'README.md']) {
      const file = posixIn(dir, name)
      let inSection = false
      asWritten(file, textOf(path.join(projectRoot, file)))
        .split(/\r?\n/)
        .forEach((text, index) => {
          if (text.startsWith('## ')) inSection = name !== 'README.md' && text.startsWith(WORKFLOW_SECTION_MARKER)
          if ((inSection && PROJECT_URL_LINE.test(text)) || hosts.some((host) => host.test(text))) found.push({ file, line: index + 1 })
        })
    }
  }
  return found
}

/** The manifests of the apps that still hold a URL that is no board. One that cannot be read is left out. */
export function findJiraSiteManifests(projectRoot: string, appDirs: string[]): string[] {
  return appDirs
    .map((dir) => posixIn(dir, '.saasfoundry.json'))
    .filter((file) => {
      try {
        const { workflow } = parseManifestText(textOf(path.join(projectRoot, file)))
        return Boolean(workflow?.projectUrl) && boardUrlOf(workflow) === undefined
      } catch {
        return false
      }
    })
}

function textOf(file: string): string {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fs.readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}
