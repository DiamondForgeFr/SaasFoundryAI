import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * #1367 — the rotating halo of `.glow-card` (auth cards, every dialog) was a 99999px square
 * conic gradient. WebKit (WPE, under Playwright) allocated about 9 GiB for that animated layer
 * as soon as the reset-password page rendered, starved the CI runner, and kept the main thread
 * so busy that the "Update password" click timed out. The square is now sized from the card
 * itself (container query units), large enough to cover the card's diagonal at every angle.
 *
 * Both stylesheets carry the rule: the multirepo app inlines it, the monorepo app imports it
 * from the ui-primitives theme. These guards read the templates, so they run on every commit.
 */

const SCAFFOLDS = resolve(__dirname, '../../../../scaffolds')
const STYLESHEETS = {
  multirepo: resolve(SCAFFOLDS, 'blueprints/web/src/index.css'),
  monorepo: resolve(SCAFFOLDS, 'overlays/monorepo/root/packages/ui-primitives/src/theme.css')
}

/** The declarations of the first rule whose selector list is exactly `selectors`. */
const declarationsOf = (css: string, selectors: string[]): Record<string, string> => {
  const escaped = selectors.map((selector) => selector.replace(/[.*+?^${}()|[\]\\:]/g, '\\$&')).join(',\\s*')
  const match = new RegExp(`(?:^|})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css)
  if (!match) throw new Error(`no rule for ${selectors.join(', ')}`)
  const declarations: Record<string, string> = {}
  for (const line of match[1].replace(/\/\*[\s\S]*?\*\//g, '').split(';')) {
    const colon = line.indexOf(':')
    if (colon > 0) declarations[line.slice(0, colon).trim()] = line.slice(colon + 1).trim()
  }
  return declarations
}

describe.each(Object.entries(STYLESHEETS))('glow-card halo in the %s stylesheet (#1367)', (_topology, path) => {
  const css = readFileSync(path, 'utf8')

  it('sizes the rotating conic from the card, enough to cover its diagonal at every angle', () => {
    const conic = declarationsOf(css, ['.glow-card .igw-border::before', '.glow-card .igw-glow::before'])
    expect(conic.animation).toMatch(/igw-rotate/)
    for (const dimension of [conic.width, conic.height]) {
      const cq = /^(\d+(?:\.\d+)?)cqmax$/.exec(dimension)
      expect(cq).not.toBeNull()
      // A square of side s covers a W×H box rotated at any angle when s ≥ √(W²+H²) ≤ √2·max(W, H).
      expect(Number(cq![1])).toBeGreaterThanOrEqual(142)
      // ...and stays a few cards wide: the layer WebKit rasterises grows with its square.
      expect(Number(cq![1])).toBeLessThanOrEqual(200)
    }
  })

  it('makes both halo layers the size container the cq units resolve against', () => {
    const layers = declarationsOf(css, ['.glow-card .igw-border', '.glow-card .igw-glow'])
    expect(layers['container-type']).toBe('size')
    expect(layers.position).toBe('absolute')
    expect(layers.overflow).toBe('hidden')
  })

  it('declares no giant fixed length anywhere in the stylesheet', () => {
    const code = css.replace(/\/\*[\s\S]*?\*\//g, '')
    const lengths = [...code.matchAll(/(\d+(?:\.\d+)?)px/g)].map((match) => Number(match[1]))
    expect(lengths.filter((length) => length >= 5000)).toEqual([])
  })
})
