import { BudgetGate, DEFAULT_RESERVE, HARD_CEILING_USD, MINIMUM_RESERVE } from '../../../../tests/bench/budget'
import { guaranteedTasks } from '../../../../tests/bench/estimate'
import { add, display, scale, text, usd, zero } from '../../../../tests/bench/money'

// #934 — `--budget` is a hard ceiling checked before every run with that run's own cap, overshoot reserve included.
describe('the budget gate of the replay bench', () => {
  it('lets a run start while its cap and its overshoot reserve fit in what is left', () => {
    const gate = new BudgetGate('10.00')
    expect(gate.check('8.00')).toMatchObject({ ok: true, required: '10', remaining: '10' })
  })

  it('refuses a run whose cap alone fits but whose overshoot reserve does not', () => {
    const gate = new BudgetGate('10.00')
    const decision = gate.check('8.01')
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain('overshoot reserve')
    expect(decision.reason).toContain('$10.01')
  })

  it('counts what a run really cost, an overshoot included, before the next check', () => {
    const gate = new BudgetGate('10.00', MINIMUM_RESERVE)
    expect(gate.check('4.00').ok).toBe(true)
    // The host stops a run after the response that crossed its cap: one run can cost more than its cap.
    expect(gate.record('5.25', '4.00')).toEqual({ overshoot: '1.25' })
    expect(gate.spent).toBe('5.25')
    expect(gate.remaining).toBe('4.75')
    expect(gate.check('4.32').ok).toBe(false)
    expect(gate.check('4.31').ok).toBe(true)
  })

  it('never reports a negative overshoot or remaining amount', () => {
    const gate = new BudgetGate('1.00', MINIMUM_RESERVE)
    expect(gate.record('0.20', '0.50')).toEqual({ overshoot: '0' })
    gate.record('2.00', '1.00')
    expect(gate.remaining).toBe('0')
    expect(gate.check('0.01').ok).toBe(false)
  })

  it('adds amounts exactly: forty runs of ten cents spend four dollars, not 4.000000000000002', () => {
    const gate = new BudgetGate('4.00', MINIMUM_RESERVE)
    for (let run = 0; run < 40; run += 1) gate.record(String(0.1), '0.50')
    expect(gate.spent).toBe('4')
    expect(gate.check('0.01').ok).toBe(false)
  })

  it('keeps the default reserve at a quarter of the cap and refuses a budget of zero', () => {
    expect(DEFAULT_RESERVE).toBe('0.25')
    expect(() => new BudgetGate('0')).toThrow('above zero')
  })

  it('refuses an overshoot reserve below its floor: --reserve 0 would let the caps reach the ceiling to the cent', () => {
    expect(MINIMUM_RESERVE).toBe('0.10')
    expect(() => new BudgetGate('10', '0')).toThrow('below the floor of 0.10')
    expect(() => new BudgetGate('10', '0.09')).toThrow('--reserve can raise it, never lower it')
    expect(() => new BudgetGate('10', '0.099999')).toThrow('below the floor')
    expect(() => new BudgetGate('10', '0.10')).not.toThrow()
    expect(() => new BudgetGate('10', '0.50')).not.toThrow()
    // The estimate of a plan builds a gate too: it cannot be asked for with a smaller reserve either.
    expect(() => guaranteedTasks({ candidates: [{ provider: 'claude-code', model: 'm', effort: 'high', capUsd: '1' }], tasks: 1, budget: '10', reserve: '0' })).toThrow('below the floor')
  })

  it('refuses what is not an amount of money', () => {
    expect(() => usd('1,50')).toThrow('Not an amount of money')
    expect(() => usd('-1')).toThrow('Not an amount of money')
    expect(() => usd(Number.NaN)).toThrow('Not an amount of money')
    expect(() => new BudgetGate('abc')).toThrow('Not an amount of money')
  })
})

describe('the lifetime budget of the replay bench', () => {
  it('counts what the bench already spent on this computer: the budget is a ceiling on everything, not on this run', () => {
    const gate = new BudgetGate('40', MINIMUM_RESERVE, '9.50')
    expect(gate.startedFrom).toBe('9.5')
    expect(gate.spent).toBe('9.5')
    expect(gate.remaining).toBe('30.5')
    expect(gate.check('27.72').ok).toBe(true)
    expect(gate.check('27.73').ok).toBe(false)
    gate.record('2', '2')
    expect(gate.spent).toBe('11.5')
    expect(gate.spentSinceStart).toBe('2')
  })

  it('refuses a run the earlier pilot already used the money of', () => {
    const gate = new BudgetGate('10', '0.25', '9.00')
    const decision = gate.check('1.00')
    expect(decision.ok).toBe(false)
    expect(decision.remaining).toBe('1')
    expect(decision.reason).toContain('overshoot reserve')
  })

  it('has a hard ceiling of 40 written in the code, that a flag can lower and never raise', () => {
    expect(HARD_CEILING_USD).toBe('40')
    expect(() => new BudgetGate('40')).not.toThrow()
    expect(() => new BudgetGate('25')).not.toThrow()
    expect(() => new BudgetGate('40.01')).toThrow('above the hard ceiling of $40')
    expect(() => new BudgetGate('100')).toThrow('can lower it, never raise it')
  })

  it('stops a bench that has spent the whole ceiling, whatever the flag says', () => {
    const gate = new BudgetGate('40', MINIMUM_RESERVE, '40')
    expect(gate.check('0.01').ok).toBe(false)
    expect(gate.remaining).toBe('0')
  })
})

describe('the money of the replay bench', () => {
  it('rounds an amount up at 1e-8 and prints it without a float', () => {
    expect(text(usd(0.123456789))).toBe('0.12345679')
    expect(text(add(usd('0.1'), usd('0.2')))).toBe('0.3')
    expect(text(scale(usd('2'), '1.25'))).toBe('2.5')
    expect(text(zero())).toBe('0')
  })

  it('shows cents above a cent and four decimals below', () => {
    expect(display(usd('12.3456'))).toBe('$12.35')
    expect(display(usd('0.0042'))).toBe('$0.0042')
  })
})
