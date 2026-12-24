import { catalogueFamilies, getModelPriceCatalogue, modelFamily, modelPriceIssues } from '../../../harness/model-prices'
import { declaredVersionKey, familyOf, isFamilyAlias, mapReportedModel, plainlyOfFamily, sameFamily, versionKey } from '../../../harness/model-versions'

describe('versions and families of models (#1517, FR-AEX-017)', () => {
  describe('the family of a model', () => {
    it('is declared by the price catalogue for every model it lists, never read from the shape of an id', () => {
      const models = getModelPriceCatalogue().models
      for (const [model, price] of Object.entries(models)) expect({ model, family: price.family }).toEqual({ model, family: expect.stringMatching(/^[a-z][a-z0-9-]*$/) })
      expect(catalogueFamilies()).toEqual(['haiku', 'opus', 'sonnet'])
      expect(modelFamily('claude-sonnet-5-5')).toBe('sonnet')
      expect(modelFamily('claude-opus-5-5')).toBe('opus')
      expect(modelFamily('claude-haiku-5-5')).toBe('haiku')
      // The two versions the catalogue listed after this entry was written carry their family too: a statistic reads it for every version a host reports
      expect(modelFamily('claude-sonnet-5-6')).toBe('sonnet')
      expect(modelFamily('claude-opus-5-6')).toBe('opus')
    })

    it('answers for a dated snapshot of a listed version, and for nothing the catalogue does not list', () => {
      expect(modelFamily('claude-sonnet-5-5-20261001')).toBe('sonnet')
      expect(modelFamily('claude-sonnet-5-5@20261001')).toBe('sonnet')
      // Looks like an Opus, is nobody's: a family guessed from a name is a guess about what a statistic measures
      expect(modelFamily('claude-opus-9-9')).toBeUndefined()
      expect(modelFamily(null)).toBeUndefined()
      expect(modelFamily('')).toBeUndefined()
    })

    it('names a family alias as its own family, and tells an alias from a version', () => {
      expect(['opus', 'sonnet', 'haiku'].map(isFamilyAlias)).toEqual([true, true, true])
      expect(['claude-opus-5-5', 'gpt-6-luna', 'k3.1-pro', 'Opus', 'opus-5', '', null, undefined].map(isFamilyAlias)).toEqual([false, false, false, false, false, false, false, false])
      expect(familyOf('sonnet')).toBe('sonnet')
      expect(familyOf('claude-sonnet-5-5')).toBe('sonnet')
      expect(familyOf('claude-sonnet-9-9')).toBeUndefined()
    })

    it('joins two names into one family only when both are known, or when they are one name', () => {
      expect(sameFamily('claude-haiku-5-5', 'haiku')).toBe(true)
      expect(sameFamily('haiku', 'claude-haiku-5-5-20261001')).toBe(true)
      expect(sameFamily('claude-haiku-5-5', 'claude-haiku-5-5')).toBe(true)
      expect(sameFamily('claude-haiku-5-5', 'sonnet')).toBe(false)
      // A model nobody listed is of its own name only: it does not join a family by resemblance
      expect(sameFamily('claude-haiku-9-9', 'claude-haiku-5-5')).toBe(false)
      expect(sameFamily('claude-haiku-9-9', 'haiku')).toBe(false)
      expect(sameFamily('claude-haiku-9-9', 'claude-haiku-9-9')).toBe(true)
    })

    it('refuses a catalogue entry whose family is not a lowercase name, and a project price that declares one', () => {
      const price = { input: '1', output: '2', source: 's', url: 'https://example.com', date: '2026-12-23', note: 'n' }
      expect(modelPriceIssues({ ...price, family: 'sonnet' }, 'models.x', true)).toEqual([])
      expect(modelPriceIssues(price, 'models.x', true)).toEqual([])
      expect(modelPriceIssues({ ...price, family: 'Sonnet 5' }, 'models.x', true).join('\n')).toContain('family must be a lowercase family name')
      expect(modelPriceIssues({ ...price, family: 7 }, 'models.x', true).join('\n')).toContain('family must be a lowercase family name')
      // A project declares a price for a model, not a family: that stays the catalogue's word
      expect(modelPriceIssues({ input: '1', output: '2', family: 'sonnet' }, 'prices.x').join('\n')).toContain('family is not a price field')
    })
  })

  describe('the version a run ran', () => {
    it('keeps a dated snapshot of a version as that version', () => {
      expect(versionKey('claude-sonnet-5-5-20261001')).toBe('claude-sonnet-5-5')
      expect(versionKey('claude-sonnet-5-5@20261001')).toBe('claude-sonnet-5-5')
      expect(versionKey('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
      expect(versionKey('sonnet')).toBe('sonnet')
    })

    it('reads the id a host reports as it is when it is an Anthropic id', () => {
      expect(mapReportedModel('claude-sonnet-5-6')).toBe('claude-sonnet-5-6')
      expect(mapReportedModel('claude-sonnet-5-6-20261201')).toBe('claude-sonnet-5-6-20261201')
      expect(mapReportedModel('  claude-opus-5-6  ')).toBe('claude-opus-5-6')
      // Not a Claude id, and not this module's business: the id is kept for the host whose model it is
      expect(mapReportedModel('gpt-6.1-sol')).toBe('gpt-6.1-sol')
    })

    it.each([
      ['a global cross-region profile', 'global.anthropic.claude-sonnet-5-6-20261201-v1:0', 'claude-sonnet-5-6-20261201'],
      ['a regional profile', 'us.anthropic.claude-opus-5-6-v1:0', 'claude-opus-5-6'],
      ['a profile of a region with a dash', 'us-gov.anthropic.claude-sonnet-5-6-v2:1', 'claude-sonnet-5-6'],
      ['a model id with no region', 'anthropic.claude-haiku-5-5-v1:0', 'claude-haiku-5-5'],
      ['a Vertex id with its snapshot after an at sign', 'claude-sonnet-5-6@20261201', 'claude-sonnet-5-6-20261201']
    ])('maps %s to the Anthropic id it names', (_, reported, expected) => {
      expect(mapReportedModel(reported)).toBe(expected)
    })

    it.each([
      ['an ARN of a foundation model', 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-5-6-v1:0'],
      ['an ARN of an inference profile', 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-sonnet-5-6-v1:0'],
      ['an ARN in capitals', 'ARN:aws:bedrock:eu-west-1:123456789012:application-inference-profile/abc123'],
      ['a placeholder a host puts where no model answered', '<synthetic>'],
      ['an empty report', '   '],
      ['an id with characters no id has', 'claude sonnet/5.6'],
      ['an id too long to be one', `claude-${'x'.repeat(200)}`],
      ['something that is not text', 42],
      ['nothing', undefined]
    ])('cannot map %s: the version is unknown', (_, reported) => {
      expect(mapReportedModel(reported)).toBeNull()
    })

    it('passes a family alias through, for the caller to see that it names no version', () => {
      expect(mapReportedModel('sonnet')).toBe('sonnet')
      expect(isFamilyAlias(mapReportedModel('sonnet'))).toBe(true)
    })

    it('keys what a tier names as the id its runs are stored under: a cloud id and its snapshot are the Anthropic version', () => {
      expect(declaredVersionKey('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
      expect(declaredVersionKey('claude-sonnet-5-5-20261001')).toBe('claude-sonnet-5-5')
      expect(declaredVersionKey('us.anthropic.claude-sonnet-5-5-20261001-v1:0')).toBe('claude-sonnet-5-5')
      expect(declaredVersionKey('sonnet')).toBe('sonnet')
      // What cannot be mapped keeps its own name
      expect(declaredVersionKey('<synthetic>')).toBe('<synthetic>')
    })
  })

  describe('a name that plainly belongs to a family (a floor only ever excludes)', () => {
    it('is a claude id of the family, a cloud decoration removed, catalogued or not', () => {
      for (const model of [
        'claude-haiku-5-5',
        'claude-haiku-5-6',
        'claude-haiku-4-5-20250101',
        'us.anthropic.claude-haiku-5-5-v1:0',
        'global.anthropic.claude-haiku-5-6-20261201-v1:0',
        'claude-haiku'
      ]) {
        expect({ model, plain: plainlyOfFamily('haiku', model) }).toEqual({ model, plain: true })
      }
    })

    it('is also the name in any case, and the older generations of ids (#1516, the floor of terminal-ci)', () => {
      for (const model of [
        'CLAUDE-HAIKU-5-5',
        'Claude-Haiku-5-5',
        ' claude-haiku-5-5 ',
        'claude-3-5-haiku-20241022',
        'claude-3-haiku-20240307',
        'claude-3-5-haiku-latest',
        'US.ANTHROPIC.CLAUDE-3-5-HAIKU-20241022-V1:0'
      ]) {
        expect({ model, plain: plainlyOfFamily('haiku', model) }).toEqual({ model, plain: true })
      }
      // Another family stays another family, whatever the generation
      for (const model of ['claude-3-5-sonnet-20241022', 'claude-3-opus-20240229', 'claude-3-5-haikus-20241022']) {
        expect({ model, plain: plainlyOfFamily('haiku', model) }).toEqual({ model, plain: false })
      }
    })

    // The floor reads names more widely than the statistics do: it only excludes. What a stored run is attributed to must not move with it.
    it('does not widen what a stored line is attributed to: the version, the family and the alias are read as before', () => {
      for (const model of ['HAIKU', 'Haiku', 'CLAUDE-HAIKU-5-5', 'claude-3-5-haiku-20241022', 'claude-3-haiku-20240307']) {
        expect({ model, alias: isFamilyAlias(model), family: familyOf(model), same: sameFamily('haiku', model) }).toEqual({ model, alias: false, family: undefined, same: false })
        expect(mapReportedModel(model)).toBe(model)
        expect(versionKey(model)).toBe(model.replace(/-\d{8}$/, ''))
      }
    })

    it('is not another family, a name that only contains the family, or something that is no model', () => {
      for (const model of [
        'claude-sonnet-5-5',
        'sonnet',
        'haiku',
        'my-claude-haiku-5-5',
        'claude-haikus-5',
        'gpt-6-luna',
        'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-haiku-5-5-v1:0',
        '<synthetic>'
      ]) {
        expect({ model, plain: plainlyOfFamily('haiku', model) }).toEqual({ model, plain: false })
      }
      expect(plainlyOfFamily('hai.*', 'claude-haiku-5-5')).toBe(false)
    })
  })
})
