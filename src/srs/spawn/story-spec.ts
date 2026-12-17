import { StoryTicketBodySpec, Complexity, FrItem } from '../../builders/srs/types'
import { EpicPageContent, FrPageContent } from './page-content'

/**
 * What the Story of an FR says, worked out from the SRS pages alone. `spawn` files a Story from it and
 * `sf srs resync-story` (#1057) works it out again after the FR is amended: both go through this one function,
 * so a Story that was just spawned re-syncs to no change.
 */
export interface StoryPages {
  fr: { id: string; title: string }
  /** The FR page, read; absent when it could not be read as an FR page. */
  page?: FrPageContent
  /** The feature page: it holds the UR narratives and the DS titles an FR page only names. */
  feature: EpicPageContent
  frPageUrl: string
  /** The page that holds the FR, a version or the feature itself: what the Story calls its Epic spec. */
  holderPageUrl?: string
  /** `--complexity` of the spawn: the level of an FR page that states none. */
  fallbackComplexity?: Complexity
}

export interface StoryFromPages {
  spec: StoryTicketBodySpec
  /** `<FR id>: <title>`, which is how spawn names a Story and how the board finds it again. */
  title: string
  /** From the FR page, else the fallback: the label the Story needs to leave Backlog (#901). */
  complexity?: Complexity
}

export function storySpecFromPages(input: StoryPages): StoryFromPages {
  const { page, feature, fr: ref } = input
  const fr: FrItem = {
    id: ref.id,
    title: ref.title,
    description: page?.description,
    priority: page?.priority,
    complexity: page?.complexity,
    urRefs: page?.urRefs,
    dsRefs: page?.dsRefs,
    tcRefs: page?.tcRefs
  }
  const spec: StoryTicketBodySpec = {
    fr,
    frPageUrl: input.frPageUrl,
    mainSpecUrl: input.holderPageUrl,
    // The feature page holds the UR narratives and DS titles the FR page only names
    urRefs: page?.urRefs.map((id) => ({ id, narrative: feature.urs.get(id) ?? '' })),
    acceptanceCriteria: page?.acceptanceCriteria.map((text, index) => ({ id: `AC-${index + 1}`, text, sourceFr: fr.id })),
    dsRefs: page?.dsRefs.map((id) => ({ id, title: feature.ds.get(id) || undefined })),
    constraints: page ? [...page.validationRules, ...(page.securityRationale ? [page.securityRationale] : [])] : undefined
  }
  return { spec, title: `${fr.id}: ${fr.title}`, complexity: fr.complexity ?? input.fallbackComplexity }
}
