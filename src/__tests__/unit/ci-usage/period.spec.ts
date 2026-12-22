import { CiPlacementError } from '../../../ci/placement-record'
import { inPeriod, overlapSeconds, usagePeriod } from '../../../ci/usage-period'
import { formatDuration, plural, printable } from '../../../ci/usage-text'

// #1424 (FR-CIP-009) — the month of the report, the part of a job that falls in it, and the words that carry other people's text to a terminal.

const NOW = new Date('2026-12-22T14:03:00Z')

const thrown = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

describe('usagePeriod', () => {
  it('reads --month with no value, and no flag at all, as the current month, to date', () => {
    for (const value of [true, undefined]) {
      const period = usagePeriod(value, NOW)
      expect(period.month).toBe('2026-12')
      expect(period.from.toISOString()).toBe('2026-12-01T00:00:00.000Z')
      expect(period.to.toISOString()).toBe('2027-01-01T00:00:00.000Z')
      expect(period.state).toBe('in-progress')
    }
  })

  it('reads a given month, in UTC, and calls a month that has ended complete', () => {
    const period = usagePeriod('2026-11', NOW)
    expect(period).toMatchObject({ month: '2026-11', state: 'complete' })
    expect(period.from.toISOString()).toBe('2026-11-01T00:00:00.000Z')
    expect(period.to.toISOString()).toBe('2026-12-01T00:00:00.000Z')
  })

  it('does not move with the time zone of the computer: the month is the one of UTC at the instant it is read', () => {
    // 23:30 on 31 December in UTC is still December, whatever the clock on the wall says
    expect(usagePeriod(true, new Date('2026-12-31T23:30:00Z')).month).toBe('2026-12')
    expect(usagePeriod(true, new Date('2027-01-01T00:00:00Z')).month).toBe('2027-01')
  })

  it('closes the year: December ends at the first instant of January', () => {
    expect(usagePeriod('2026-12', NOW).to.toISOString()).toBe('2027-01-01T00:00:00.000Z')
  })

  it.each(['2026-13', '2026-00', '2026-1', '26-12', '2026/12', 'december', '', '2007-12', ' 2026-12', '2026-12\n'])('refuses %j, which is not a month as YYYY-MM from 2008 on', (value) => {
    expect(() => usagePeriod(value, NOW)).toThrow(CiPlacementError)
    expect(thrown(() => usagePeriod(value, NOW))).toMatchObject({ exitCode: 1, remediation: expect.stringContaining('--month 2026-12') })
  })

  it('refuses a month that has not started, rather than report nothing for it', () => {
    expect(() => usagePeriod('2027-01', NOW)).toThrow('2027-01 has not started')
    expect(usagePeriod('2026-12', NOW).state).toBe('in-progress')
  })

  it('prints no control character of what it refuses', () => {
    let message = ''
    try {
      usagePeriod('2026-1\u001b[31m\u202e2', NOW)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('--month takes a month')
    for (const unsafe of ['\u001b', '\u202e']) expect(message).not.toContain(unsafe)
  })
})

describe('overlapSeconds and inPeriod', () => {
  const december = usagePeriod('2026-12', NOW)
  const ms = (instant: string) => Date.parse(instant)

  it('counts the whole of a job that ran inside the month', () => {
    expect(overlapSeconds(ms('2026-12-03T10:00:00Z'), ms('2026-12-03T11:30:00Z'), december)).toBe(5400)
  })

  it('counts a job that crosses the end of the month for the part that fell in it, and the next month gets the rest', () => {
    const start = ms('2026-12-31T23:50:00Z')
    const end = ms('2027-01-01T00:20:00Z')
    const january = usagePeriod('2027-01', new Date('2027-02-02T00:00:00Z'))
    expect(overlapSeconds(start, end, december)).toBe(600)
    expect(overlapSeconds(start, end, january)).toBe(1200)
    expect(overlapSeconds(start, end, december) + overlapSeconds(start, end, january)).toBe(1800)
  })

  it('counts a job that crosses the start of the month for the part that fell in it', () => {
    expect(overlapSeconds(ms('2026-11-30T23:00:00Z'), ms('2026-12-01T01:00:00Z'), december)).toBe(3600)
  })

  it('counts nothing for a job that ended exactly when the month began, or began exactly when it ended', () => {
    expect(overlapSeconds(ms('2026-11-30T23:00:00Z'), ms('2026-12-01T00:00:00Z'), december)).toBe(0)
    expect(overlapSeconds(ms('2027-01-01T00:00:00Z'), ms('2027-01-01T01:00:00Z'), december)).toBe(0)
  })

  it('says whether an instant is in the month: the first instant is, the first instant of the next month is not', () => {
    expect(inPeriod(ms('2026-12-01T00:00:00Z'), december)).toBe(true)
    expect(inPeriod(ms('2026-11-30T23:59:59Z'), december)).toBe(false)
    expect(inPeriod(ms('2027-01-01T00:00:00Z'), december)).toBe(false)
  })
})

describe('printable', () => {
  it('replaces each control character, escape, bidirectional override and invisible mark by a visible ?', () => {
    expect(printable('a\u001b[31mb')).toBe('a?[31mb')
    expect(printable('line\nbreak\ttab')).toBe('line?break?tab')
    expect(printable('rtl\u202eoverride')).toBe('rtl?override')
    expect(printable('iso\u2066late\u2069d')).toBe('iso?late?d')
    expect(printable('zero\u200bwidth\u200e\u200f')).toBe('zero?width??')
    expect(printable('bom\ufeff')).toBe('bom?')
    expect(printable('c1\u009bcode')).toBe('c1?code')
    expect(printable('del\u007f')).toBe('del?')
    expect(printable('sep\u2028\u2029')).toBe('sep??')
    expect(printable('soft\u00adhyphen')).toBe('soft?hyphen')
    expect(printable('lone\ud800surrogate')).toBe('lone?surrogate')
  })

  it('keeps what is printable, accents and emoji included, and cuts a long name with an ellipsis', () => {
    expect(printable('déploiement 🚀')).toBe('déploiement 🚀')
    expect(printable('x'.repeat(100), 10)).toBe('xxxxxxx...')
    expect(printable('x'.repeat(10), 10)).toBe('xxxxxxxxxx')
  })
})

describe('formatDuration and plural', () => {
  it('writes a duration as a person reads it', () => {
    expect(formatDuration(0)).toBe('0 s')
    expect(formatDuration(45)).toBe('45 s')
    expect(formatDuration(60)).toBe('1 min')
    expect(formatDuration(3540)).toBe('59 min')
    expect(formatDuration(3600)).toBe('1 h')
    expect(formatDuration(51_120)).toBe('14 h 12 min')
    expect(formatDuration(3599)).toBe('1 h')
  })

  it('counts', () => {
    expect(plural(0, 'job')).toBe('0 jobs')
    expect(plural(1, 'job')).toBe('1 job')
    expect(plural(2, 're-run')).toBe('2 re-runs')
    expect(plural(1, 'breach', 'breaches')).toBe('1 breach')
    expect(plural(2, 'breach', 'breaches')).toBe('2 breaches')
    expect(plural(0, 'breach', 'breaches')).toBe('0 breaches')
  })
})
