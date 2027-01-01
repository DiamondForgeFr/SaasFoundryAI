import type { SaaSFoundryManifest } from './types'

/**
 * The manifest, parsed. The message of the parser quotes a fragment of the file, which may be the address of a site or a secret pasted by mistake: the
 * error says that the file does not hold, and nothing of what it holds (#1577).
 */
export function parseManifestText(text: string): SaaSFoundryManifest {
  try {
    return JSON.parse(text) as SaaSFoundryManifest
  } catch {
    throw new Error('.saasfoundry.json is not valid JSON.')
  }
}
