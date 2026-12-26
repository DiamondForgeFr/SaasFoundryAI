import { mappingOf, unanswered, walkMapping, type JiraAnswer, type JiraProject, type JiraQuestion, type WalkInput } from '../../../workflow/jira-proposal'

// #1577 — what is asked to map a workflow to a Jira project: which entries each question lists, and which one it proposes
const SOLO = ['Backlog', 'In Progress', 'AI Testing', 'In Review', 'Done']
const TYPES = ['sf-epic', 'sf-story', 'sf-task', 'sf-issue', 'sf-spike']

const status = (id: string, name: string | null, category: 'TODO' | 'IN_PROGRESS' | 'DONE') => ({ id, name, category })
const STATUSES = [status('1', 'Wishes', 'TODO'), status('2', 'Doing', 'IN_PROGRESS'), status('3', 'Checking', 'IN_PROGRESS'), status('4', 'Reading', 'IN_PROGRESS'), status('5', 'Closed', 'DONE')]

function projectOf(change: Partial<JiraProject> = {}): JiraProject {
  return {
    project: 'PROJ',
    archived: false,
    types: [
      { id: '10', level: 1, translatedName: 'Épopée' },
      { id: '11', level: 0, translatedName: 'Récit' },
      { id: '12', level: 0, translatedName: 'Tâche' },
      { id: '13', level: 0, translatedName: 'Anomalie' },
      { id: '14', level: -1, translatedName: 'Sous-tâche' }
    ],
    workflows: [{ typeIds: ['10', '11', '12', '13', '14'], initialStatusId: '1', statuses: STATUSES }],
    ...change
  }
}

const walk = (input: Partial<WalkInput> = {}): Promise<JiraAnswer[]> =>
  walkMapping({ project: projectOf(), statuses: SOLO, issueTypes: TYPES, answer: ({ proposed }: JiraQuestion) => proposed, ...input })
const proposals = (answers: JiraAnswer[]) => Object.fromEntries(answers.map(({ logical, proposed }) => [logical, proposed]))
const choicesOf = (answers: JiraAnswer[], logical: string) => answers.find((answer) => answer.logical === logical)?.choices.map(({ id }) => id)

/** Answers by logical name. */
const picking =
  (picks: Record<string, string>) =>
  ({ logical }: JiraQuestion): string | undefined =>
    picks[logical]

describe('walkMapping', () => {
  it('proposes by level, start status and category on a project in another language, and nothing where several fit', async () => {
    expect(proposals(await walk())).toEqual({
      'sf-epic': '10',
      'sf-story': undefined,
      'sf-task': undefined,
      'sf-issue': undefined,
      'sf-spike': undefined,
      subtaskType: '14',
      Backlog: '1',
      'In Progress': undefined,
      'AI Testing': undefined,
      'In Review': undefined,
      Done: '5'
    })
  })

  it('proposes an entry of the same name, whatever its case, and none when two have it', async () => {
    const project = projectOf()
    project.types[1].translatedName = 'Story'
    project.types[2].translatedName = 'TASK'
    project.types[3].translatedName = 'Bug'
    project.types.push({ id: '15', level: 0, translatedName: 'Spike' })
    project.workflows[0].statuses = [STATUSES[0], status('2', 'In progress', 'IN_PROGRESS'), status('3', 'AI testing', 'IN_PROGRESS'), status('4', 'ai testing', 'IN_PROGRESS'), STATUSES[4]]
    expect(proposals(await walk({ project }))).toMatchObject({
      'sf-story': '11',
      'sf-task': '12',
      'sf-issue': '13',
      'sf-spike': '15',
      'In Progress': '2',
      'AI Testing': undefined,
      'In Review': undefined
    })

    project.types.push({ id: '16', level: 0, translatedName: 'story' })
    expect(proposals(await walk({ project }))['sf-story']).toBeUndefined()
  })

  it('lists for a type its level only, and the statuses that every mapped type has', async () => {
    const project = projectOf({
      workflows: [
        { typeIds: ['11', '12', '13', '14'], initialStatusId: '1', statuses: STATUSES },
        { typeIds: ['10'], initialStatusId: '1', statuses: STATUSES.filter(({ id }) => id !== '3') },
        { typeIds: ['99'], initialStatusId: '9', statuses: [] }
      ]
    })
    const answers = await walk({ project, answer: (question) => question.proposed ?? question.choices[0]?.id })
    expect(choicesOf(answers, 'sf-epic')).toEqual(['10'])
    expect(choicesOf(answers, 'sf-story')).toEqual(['11', '12', '13'])
    expect(choicesOf(answers, 'subtaskType')).toEqual(['14'])
    // 3 is not in the workflow of the Epics, 5 is in the Done category, and a status is taken once
    expect(choicesOf(answers, 'Backlog')).toEqual(['1', '2', '4'])
    expect(choicesOf(answers, 'In Progress')).toEqual(['2', '4'])
    expect(choicesOf(answers, 'AI Testing')).toEqual(['4'])
    expect(choicesOf(answers, 'In Review')).toEqual([])
    expect(choicesOf(answers, 'Done')).toEqual(['5'])
    expect(unanswered(answers).map(({ logical }) => logical)).toEqual(['In Review'])
  })

  it('proposes no start status when the mapped types do not start in the same one', async () => {
    const project = projectOf({
      workflows: [
        { typeIds: ['11', '12', '13', '14'], initialStatusId: '1', statuses: STATUSES },
        { typeIds: ['10'], initialStatusId: '2', statuses: STATUSES }
      ]
    })
    expect(proposals(await walk({ project })).Backlog).toBeUndefined()
  })

  it('proposes no Done when two statuses are of that category', async () => {
    const project = projectOf()
    project.workflows[0].statuses = [...STATUSES, status('6', 'Dropped', 'DONE')]
    expect(proposals(await walk({ project })).Done).toBeUndefined()
  })

  it('lets a status after Done be of any category', async () => {
    const project = projectOf()
    project.workflows[0].statuses = [...STATUSES, status('6', 'Dropped', 'DONE')]
    const answers = await walk({ project, statuses: ['Backlog', 'Done', 'Cancelled'], answer: picking({ Backlog: '1', Done: '5' }) })
    expect(choicesOf(answers, 'Done')).toEqual(['5', '6'])
    expect(choicesOf(answers, 'Cancelled')).toEqual(['2', '3', '4', '6'])
  })

  it('shares a type between several (AC-6), offers a spike only one that nothing uses, and never proposes the last one left', async () => {
    const answers = await walk({ answer: picking({ 'sf-epic': '10', 'sf-story': '11', 'sf-task': '12', 'sf-issue': '12', subtaskType: '14' }) })
    expect(choicesOf(answers, 'sf-issue')).toEqual(['11', '12', '13'])
    const spike = answers.find(({ logical }) => logical === 'sf-spike')
    expect(spike).toMatchObject({ choices: [{ id: '13' }], optional: true })
    expect(spike?.proposed).toBeUndefined()
  })

  it('takes the ids of the manifest first, when the project still has them, and says which ones they are', async () => {
    const current = { statuses: { 'in progress': { id: '4' }, 'AI Testing': { id: '404' } }, types: { 'sf-story': { id: '13' } }, subtaskType: { id: '14' } }
    const answers = await walk({ current })
    expect(proposals(answers)).toMatchObject({ 'In Progress': '4', 'AI Testing': undefined, 'sf-story': '13' })
    expect(answers.filter(({ held }) => held).map(({ logical }) => logical)).toEqual(['sf-story', 'subtaskType', 'In Progress'])
  })

  it.each([null, 'text', [], { statuses: 'text', types: null }, { statuses: { Backlog: null }, types: { 'sf-story': 4 } }])('reads no id in a block that does not hold: %j', async (current) => {
    expect((await walk({ current })).filter(({ held }) => held)).toEqual([])
  })
})

describe('mappingOf', () => {
  it('writes the ids with the untranslated name of the statuses, no name of a type, and leaves out an optional type with none', async () => {
    const picks = { 'sf-epic': '10', 'sf-story': '11', 'sf-task': '12', 'sf-issue': '13', subtaskType: '14', Backlog: '1', 'In Progress': '2', 'AI Testing': '3', Done: '5' }
    const project = projectOf()
    project.workflows[0].statuses = [status('1', null, 'TODO'), ...STATUSES.slice(1)]
    expect(mappingOf(await walk({ project, answer: picking(picks) }), project)).toEqual({
      statuses: { Backlog: { id: '1' }, 'In Progress': { id: '2', name: 'Doing' }, 'AI Testing': { id: '3', name: 'Checking' }, 'In Review': { id: '' }, Done: { id: '5', name: 'Closed' } },
      types: { 'sf-epic': { id: '10' }, 'sf-story': { id: '11' }, 'sf-task': { id: '12' }, 'sf-issue': { id: '13' } },
      subtaskType: { id: '14' }
    })
  })
})
