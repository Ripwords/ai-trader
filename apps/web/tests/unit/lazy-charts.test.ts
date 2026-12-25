// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type Component } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AlgoCard from '../../app/components/algo/AlgoCard.vue'
import ChartCard from '../../app/components/chart/ChartCard.vue'
import PortfolioPerformanceCard from '../../app/components/portfolio/PortfolioPerformanceCard.vue'
import PriceChart12mo from '../../app/components/research/PriceChart12mo.vue'

const lib = vi.hoisted(() => {
  const setData = vi.fn()
  const setMarkers = vi.fn()
  const remove = vi.fn()
  const setCrosshairPosition = vi.fn()
  const onCrosshair: ((p: { time?: number }) => void)[] = []
  const timeScale = () => ({ fitContent: vi.fn(), subscribeVisibleLogicalRangeChange: vi.fn(), setVisibleLogicalRange: vi.fn() })
  const createChart = vi.fn(() => ({
    addSeries: () => ({ setData, priceScale: () => ({ applyOptions: vi.fn() }) }),
    timeScale,
    remove,
    subscribeCrosshairMove: (f: (p: { time?: number }) => void) => { onCrosshair.push(f) },
    clearCrosshairPosition: vi.fn(),
    setCrosshairPosition,
  }))
  return { setData, setMarkers, remove, setCrosshairPosition, onCrosshair, createChart, createSeriesMarkers: vi.fn(() => ({ setMarkers })) }
})
vi.mock('lightweight-charts', () => ({
  CandlestickSeries: 'candle', HistogramSeries: 'hist', LineSeries: 'line',
  createChart: lib.createChart, createSeriesMarkers: lib.createSeriesMarkers,
}))

const T1 = '2026-01-01T00:00:00Z'
const T2 = '2026-01-02T00:00:00Z'
const bar = (time: string, close = 2) => ({ time, open: 1, high: 3, low: 1, close, volume: 10 })
const point = (t: string) => ({ t, netWorth: 10, cash: 5, currency: 'USD' })

const cards: [string, Component, Record<string, unknown>, Record<string, unknown>, number][] = [
  ['ChartCard', ChartCard, { code: 'US.X', ktype: '1d', bars: [bar(T1)] }, { bars: [bar(T1), bar(T2)] }, 1],
  ['PriceChart12mo', PriceChart12mo, { bars: [bar(T1)], markers: [] }, { bars: [bar(T1), bar(T2)] }, 1],
  ['PortfolioPerformanceCard', PortfolioPerformanceCard,
    { series: [point(T1)], stats: null, pending: false, capturing: false, errorMessage: '', message: '' },
    { series: [point(T1), point(T2)] }, 1],
  ['AlgoCard', AlgoCard, { equity: [{ t: T1, v: 1 }], benchmark: [], priceBars: [bar(T1)], trades: [], metrics: null },
    { equity: [{ t: T1, v: 1 }, { t: T2, v: 7 }], priceBars: [bar(T1), bar(T2, 9)] }, 2],
]

function mount(component: Component, initial: Record<string, unknown>) {
  const props = reactive({ ...initial })
  const app = createApp({ render: () => h(component, props) })
  app.component('StatTile', { render: () => null })
  const root = document.createElement('div')
  app.mount(root)
  return { app, props, root }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

beforeEach(() => {
  vi.clearAllMocks()
  lib.onCrosshair.length = 0
})

describe.each(cards)('%s', (name, component, initial, update, charts) => {
  it('draws once the library arrives, follows new data, and cleans up', async () => {
    const { app, props } = mount(component, initial)
    // Drawing right at mount would mean a static import, back in every page's first load.
    expect(lib.createChart).not.toHaveBeenCalled()
    await settle()
    expect(lib.createChart).toHaveBeenCalledTimes(charts)
    expect(lib.setData.mock.calls.some(([d]) => d.length === 1)).toBe(true)
    lib.setData.mockClear()
    Object.assign(props, update)
    await nextTick()
    expect(lib.setData.mock.calls.some(([d]) => d.length === 2)).toBe(true)
    app.unmount()
    expect(lib.remove).toHaveBeenCalledTimes(charts)
  })

  it('draws the newest data when it changes while the library loads', async () => {
    const { app, props } = mount(component, initial)
    Object.assign(props, update)
    await settle()
    expect(lib.setData.mock.calls.some(([d]) => d.length === 2)).toBe(true)
    app.unmount()
  })

  it('leaves no chart behind when it unmounts while the library loads', async () => {
    const { app } = mount(component, initial)
    app.unmount()
    await settle()
    expect(lib.createChart.mock.calls.length).toBe(lib.remove.mock.calls.length)
  })
})

it('AlgoCard mirrors the crosshair using the data shown now', async () => {
  const [, component, initial, update] = cards[3]!
  const { app, props } = mount(component, initial)
  await settle()
  Object.assign(props, update)
  await nextTick()
  const time = Date.parse(T2) / 1000
  lib.onCrosshair[0]!({ time })
  expect(lib.setCrosshairPosition).toHaveBeenLastCalledWith(7, time, expect.anything())
  lib.onCrosshair[1]!({ time })
  expect(lib.setCrosshairPosition).toHaveBeenLastCalledWith(9, time, expect.anything())
  app.unmount()
})
