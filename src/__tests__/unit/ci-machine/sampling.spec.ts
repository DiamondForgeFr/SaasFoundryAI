import {
  DEFAULT_INTERVAL_SECONDS,
  DEFAULT_WINDOW,
  DEFAULT_WINDOW_MINUTES,
  hourlyProfile,
  MAX_SAMPLES,
  MIN_MEASURED_HOURS,
  MIN_QUIET_HOURS,
  percentile,
  planSampling,
  proposeWindow,
  QUIET_LOAD_PER_CORE,
  sessionTimeoutMs,
  summarizeLoad,
  type LoadAverages
} from '../../../ci/machine/sampling'

// Sampling the load of a lent machine (#1420, TC-CIP-004): one session, a window of minutes, a pause between samples; what is read before the session ends
// is kept, and a quiet window is proposed only from a history the machine kept.

const load = (...ones: number[]): LoadAverages[] => ones.map((one) => ({ one, five: one, fifteen: one }))

describe('the sampling plan', () => {
  it('samples for ten minutes, every thirty seconds, unless told otherwise', () => {
    expect(DEFAULT_WINDOW_MINUTES).toBe(10)
    expect(DEFAULT_INTERVAL_SECONDS).toBe(30)
    expect(planSampling()).toEqual({ ok: true, plan: { windowMinutes: 10, intervalSeconds: 30, count: 20 } })
  })

  it.each([
    [1, 5, 12],
    [2, 30, 4],
    [10, 60, 10],
    [60, 120, 30],
    [1, 120, 1]
  ])('takes a window of %i minutes with a pause of %i seconds as %i samples', (window, interval, count) => {
    const result = planSampling(window, interval)
    expect(result).toEqual({ ok: true, plan: { windowMinutes: window, intervalSeconds: interval, count } })
  })

  it('stretches the pause of a long window so that the script holds at most the cap of samples', () => {
    const result = planSampling(60, 5)
    expect(result.ok && result.plan.count).toBeLessThanOrEqual(MAX_SAMPLES)
    expect(result).toEqual({ ok: true, plan: { windowMinutes: 60, intervalSeconds: 30, count: 120 } })
  })

  it.each([
    ['a window of zero', 0, 30],
    ['a window past an hour', 61, 30],
    ['a window that is not whole', 1.5, 30],
    ['a window that is text', '10', 30],
    ['a window that is NaN', Number.NaN, 30],
    ['a window that is infinite', Number.POSITIVE_INFINITY, 30],
    ['a negative window', -5, 30],
    ['a window that is null', null, 30],
    ['a pause under five seconds', 10, 4],
    ['a pause past two minutes', 10, 121],
    ['a pause that is not whole', 10, 30.5],
    ['a pause that is text', 10, '30; rm -rf /'],
    ['a pause that is NaN', 10, Number.NaN],
    ['a pause that is null', 10, null]
  ])('refuses %s, and never rounds it into a command', (_name, window, interval) => {
    const result = planSampling(window, interval)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.reason).toMatch(/whole number/)
  })

  it('ends the session two minutes after the window', () => {
    expect(sessionTimeoutMs({ windowMinutes: 10, intervalSeconds: 30, count: 20 })).toBe(720_000)
  })
})

describe('what the samples say', () => {
  it('computes the minimum, the mean, the 90th percentile and the maximum, and the same per core', () => {
    const summary = summarizeLoad(load(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), 10, 2)
    expect(summary).toEqual({
      samples: 10,
      expected: 10,
      interrupted: false,
      load: { min: 1, avg: 5.5, p90: 9, max: 10 },
      perCore: { min: 0.5, avg: 2.75, p90: 4.5, max: 5 }
    })
  })

  it('says a run that gave fewer samples than planned was interrupted, and keeps what it read', () => {
    const summary = summarizeLoad(load(0.5, 0.7, 0.9), 20, 4)
    expect(summary).toMatchObject({ samples: 3, expected: 20, interrupted: true })
    expect(summary?.load.max).toBe(0.9)
  })

  it('reads no summary from no sample, and no per-core figure without the cores', () => {
    expect(summarizeLoad([], 20, 4)).toBeNull()
    expect(summarizeLoad(load(1, 2), 2, null)?.perCore).toBeNull()
    expect(summarizeLoad(load(1, 2), 2, 0)?.perCore).toBeNull()
  })

  it('takes the nearest-rank percentile', () => {
    expect(percentile([5], 0.9)).toBe(5)
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9)
    expect(percentile([10, 1, 5], 0.5)).toBe(5)
    expect(percentile([3, 1, 2], 1)).toBe(3)
  })
})

describe('the quiet window of a machine', () => {
  const profileOf = (perHour: (hour: number) => number | null) => Array.from({ length: 24 }, (_unused, hour) => perHour(hour))

  it('averages the points of each hour over the days and divides by the cores', () => {
    const profile = hourlyProfile(
      [
        { hour: 3, load: 1 },
        { hour: 3, load: 3 },
        { hour: 14, load: 8 }
      ],
      4
    )
    expect(profile[3]).toBe(0.5)
    expect(profile[14]).toBe(2)
    expect(profile[0]).toBeNull()
    expect(profile).toHaveLength(24)
  })

  it('ignores a point whose hour is not an hour', () => {
    expect(
      hourlyProfile(
        [
          { hour: 24, load: 1 },
          { hour: -1, load: 1 },
          { hour: 1.5, load: 1 }
        ],
        1
      ).every((value) => value === null)
    ).toBe(true)
  })

  it('proposes the longest run of quiet hours, wrapping past midnight, as a measured window', () => {
    const busy = (hour: number) => (hour >= 6 && hour < 23 ? 0.6 : 0.1)
    expect(proposeWindow(profileOf(busy))).toEqual({
      status: 'measured',
      window: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '23:00', to: '06:00', measured: true }
    })
  })

  it('takes the longest of two quiet runs', () => {
    const profile = profileOf((hour) => (hour >= 1 && hour < 4 ? 0.1 : hour >= 10 && hour < 17 ? 0.1 : 0.9))
    expect(proposeWindow(profile)).toMatchObject({ status: 'measured', window: { from: '10:00', to: '17:00', measured: true } })
  })

  it('counts an hour at the threshold as quiet', () => {
    const profile = profileOf((hour) => (hour < 6 ? QUIET_LOAD_PER_CORE : 0.9))
    expect(proposeWindow(profile)).toMatchObject({ status: 'measured', window: { from: '00:00', to: '06:00', measured: true } })
  })

  it('proposes no window when the machine is quiet at every hour, and says it needs none', () => {
    expect(proposeWindow(profileOf(() => 0.05))).toEqual({ status: 'not-needed', window: null })
  })

  // A history that is long enough to say, and that never has four quiet hours in a row, says the machine has no quiet stretch. Proposing the default night
  // there would put the jobs on a machine that was measured busy at that hour, under the label "a default": it proposes nothing, and says none was found.
  it('proposes no window, and says none was found, when the history is long enough and has no quiet stretch', () => {
    const profile = profileOf((hour) => (hour >= 2 && hour < 2 + (MIN_QUIET_HOURS - 1) ? 0.1 : 0.9))
    expect(proposeWindow(profile)).toEqual({ status: 'none-found', window: null })
    expect(proposeWindow(profileOf(() => 0.9))).toEqual({ status: 'none-found', window: null })
  })

  it('falls back to the default, said not to be measured, when the history holds too few hours to say', () => {
    const proposal = proposeWindow(profileOf((hour) => (hour < 8 ? 0.1 : null)))
    expect(proposal).toEqual({ status: 'default-too-little', window: { ...DEFAULT_WINDOW, days: [...DEFAULT_WINDOW.days] } })
    expect(DEFAULT_WINDOW).toMatchObject({ from: '20:00', to: '07:00', measured: false })
  })

  it('falls back to the default, said not to be measured, when the machine kept no history', () => {
    expect(proposeWindow(null)).toEqual({ status: 'default-no-history', window: { ...DEFAULT_WINDOW, days: [...DEFAULT_WINDOW.days] } })
  })

  it('does not share the days of the default between its callers', () => {
    const first = proposeWindow(null)
    first.window?.days.pop()
    expect(proposeWindow(null).window?.days).toHaveLength(7)
    expect(DEFAULT_WINDOW.days).toHaveLength(7)
  })

  it('says none was found only when every hour of the day was measured: a gap in the history is not a busy hour', () => {
    expect(MIN_MEASURED_HOURS).toBe(12)
    // eleven busy hours are too little to say anything; twelve busy hours and twelve that were never measured may hide the quiet stretch
    expect(proposeWindow(profileOf((hour) => (hour < MIN_MEASURED_HOURS - 1 ? 0.9 : null))).status).toBe('default-too-little')
    expect(proposeWindow(profileOf((hour) => (hour < MIN_MEASURED_HOURS ? 0.9 : null))).status).toBe('default-too-little')
    expect(proposeWindow(profileOf(() => 0.9)).status).toBe('none-found')
  })

  it('measures a window from a partial history only when it holds at least half a day', () => {
    expect(proposeWindow(profileOf((hour) => (hour < 8 ? 0.1 : null))).status).toBe('default-too-little')
    expect(proposeWindow(profileOf((hour) => (hour < 12 ? 0.1 : null)))).toMatchObject({ status: 'measured', window: { from: '00:00', to: '12:00', measured: true } })
  })
})
