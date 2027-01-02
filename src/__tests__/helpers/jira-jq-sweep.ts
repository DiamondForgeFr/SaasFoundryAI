/**
 * What has to hold whatever call of jq breaks, one test for each call (#1645, #1655). One test for all the calls runs the script 20 to 60 times under one time
 * limit, which a loaded machine passes, and its failure does not say which call is wrong.
 */
export interface JqSweep {
  /** The number of calls of jq in a run where nothing breaks. Jest names its tests before it runs one, so it is written in the spec. */
  calls: number
  /** Counts them in a real run. */
  count: () => Promise<number>
  /** The run whose nth call breaks, and what has to hold. */
  check: (call: number) => Promise<unknown>
}

export function eachJqCall({ calls, count, check }: JqSweep): void {
  it('these are all the calls of jq of a run: when their number changes, set `calls` to it', async () => {
    expect(await count()).toBe(calls)
  })

  it.each(Array.from({ length: calls }, (_, index) => index + 1))('call %i', async (call) => {
    await check(call)
  })
}

/** The result of `run`, made once, by the first test that needs it. */
export function once<T>(run: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined
  return () => (result ??= run())
}
