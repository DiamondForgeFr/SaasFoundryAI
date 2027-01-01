import { readFileSync } from 'node:fs'

import { type PageRef, type RawContent, type SrsAdapter } from '../../builders/srs/types'
import { registerSrsBackend } from '../../srs'
import { parseArgs as parseResyncArgs, runResyncStory } from '../../srs/bin/resync-story'
import { parseArgs, runSpawn } from '../../srs/bin/spawn'

/**
 * `sf srs spawn` in a process of its own, on an SRS that is a file: spawn waits for its children without the event loop, so it cannot run in the process
 * that serves the stub site (#1579). Started with the path of the file, then the options of spawn. The file holds the pages by id, the feature first.
 * `resync-story` before the options runs that command instead, whose tree starts at the root page of the manifest.
 */
export const FILE_BACKEND = 'srs-from-a-file'
export interface FilePage {
  title: string
  children: string[]
  blocks: RawContent['blocks']
}

if (process.argv[1]?.includes('spawn-from-file')) {
  const [, , file, ...options] = process.argv
  const pages = JSON.parse(readFileSync(file, 'utf8')) as Record<string, FilePage>
  const refOf = (id: string): PageRef => ({ id, url: `https://www.notion.so/${id}`, title: pages[id].title })
  const adapter = {
    init: async () => undefined,
    resolveParent: async () => {
      const { id, url, title } = refOf(Object.keys(pages)[0])
      return { id, url, name: title }
    },
    fetchPage: async (id: string): Promise<RawContent> => ({ pageId: id, title: pages[id].title, url: refOf(id).url, blocks: pages[id].blocks }),
    listChildren: async (id: string): Promise<PageRef[]> => pages[id].children.map(refOf)
  }
  registerSrsBackend(FILE_BACKEND, () => adapter as unknown as SrsAdapter)
  const run = options[0] === 'resync-story' ? runResyncStory(parseResyncArgs(options.slice(1))) : runSpawn(parseArgs(options))
  void run.then((code) => {
    process.exitCode = code
  })
}
