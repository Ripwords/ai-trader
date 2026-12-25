// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import PortfolioPerformanceCard from '../../app/components/portfolio/PortfolioPerformanceCard.vue'
import StatTile from '../../app/components/ui/StatTile.vue'

const stats = {
  count: 2, firstAt: '2026-01-01T00:00:00Z', lastAt: '2026-01-31T00:00:00Z', currency: 'MYR',
  netWorthChangePct: 20, largestNetWorthFallPct: -4, netWorthChangeByPeriodPct: { d1: 1, d7: 2, d30: 20 },
}
const point = (t: string, netWorth: number) => ({ t, source: 'auto', netWorth, cash: 10, positionsValue: netWorth - 10, currency: 'MYR' })

describe('PortfolioPerformanceCard', () => {
  it('presents the figures as net worth with deposits in them, never as a return', () => {
    const w = mount(PortfolioPerformanceCard, {
      props: {
        series: [point('2026-01-01T00:00:00Z', 100), point('2026-01-31T00:00:00Z', 120)],
        stats, pending: false, capturing: false, errorMessage: '', message: '',
      },
      global: { components: { StatTile } },
    })
    const text = w.text()
    expect(w.findAll('.stat-tile__label').map(l => l.text())).toEqual(['change', 'largest fall', '1 day', '7 days', '30 days'])
    expect(w.find('h2').text()).toBe('net worth history')
    expect(text).toContain('Deposits and withdrawals are included')
    expect(text).not.toMatch(/return|drawdown|performance/i)
    w.unmount()
  })
})
