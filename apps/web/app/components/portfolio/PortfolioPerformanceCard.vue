<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type { IChartApi, ISeriesApi, UTCTimestamp } from 'lightweight-charts'
import type { EquityPoint, PerformanceStats } from '../../../server/lib/portfolio-history'
import { fmtPct, pnlTone } from '../../utils/portfolio-view'

const props = defineProps<{
  series: EquityPoint[]
  stats: PerformanceStats | null
  pending: boolean
  capturing: boolean
  errorMessage: string
  message: string
}>()

const emit = defineEmits<{ capture: [] }>()

const ACCENT = '#d4a96a'
const CASH = '#6b6558'

const chartEl = ref<HTMLDivElement | null>(null)
const failed = ref(false)
let chart: IChartApi | undefined
let netWorthLine: ISeriesApi<'Line'> | undefined
let cashLine: ISeriesApi<'Line'> | undefined

function toUnix(t: string): UTCTimestamp {
  return Math.floor(new Date(t).getTime() / 1000) as UTCTimestamp
}

function makeBaseOptions() {
  return {
    layout: {
      background: { color: 'transparent' },
      textColor: '#b6b1a4',
      fontFamily: 'JetBrains Mono, ui-monospace, monospace',
      fontSize: 11,
    },
    grid: {
      vertLines: { color: 'rgba(255, 245, 230, 0.04)' },
      horzLines: { color: 'rgba(255, 245, 230, 0.04)' },
    },
    rightPriceScale: { borderColor: 'rgba(255, 245, 230, 0.08)' },
    timeScale: { borderColor: 'rgba(255, 245, 230, 0.08)' },
    crosshair: {
      vertLine: { color: ACCENT, width: 1 as const, style: 2 as const, labelBackgroundColor: ACCENT },
      horzLine: { color: ACCENT, width: 1 as const, style: 2 as const, labelBackgroundColor: ACCENT },
    },
    autoSize: true,
  }
}

function render() {
  if (!netWorthLine || !cashLine) return
  // lightweight-charts requires strictly ascending unique times — snapshots
  // taken the same second (auto + manual) would violate that, so dedupe.
  const seen = new Set<number>()
  const points = props.series.filter((p) => {
    const t = toUnix(p.t)
    if (seen.has(t)) return false
    seen.add(t)
    return true
  })
  netWorthLine.setData(points.map(p => ({ time: toUnix(p.t), value: p.netWorth })))
  cashLine.setData(points.map(p => ({ time: toUnix(p.t), value: p.cash })))
  chart?.timeScale().fitContent()
}

function mountChart(lib: typeof import('lightweight-charts'), el: HTMLElement) {
  chart = lib.createChart(el, { ...makeBaseOptions(), height: 220 })
  netWorthLine = chart.addSeries(lib.LineSeries, {
    color: ACCENT, lineWidth: 2,
    priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
  })
  cashLine = chart.addSeries(lib.LineSeries, {
    color: CASH, lineWidth: 1, lineStyle: 2,
    priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
  })
}

// The container sits behind v-else="hasHistory", so it can appear after
// mount (first snapshot captured from the empty state). Build the chart
// whenever the element shows up, not only on mount.
watch(chartEl, async (el) => {
  if (!el || chart) return
  let lib: typeof import('lightweight-charts')
  try {
    lib = await import('lightweight-charts')
  } catch {
    failed.value = true
    return
  }
  if (chart || chartEl.value !== el) return // gone or replaced while loading
  mountChart(lib, el)
  render()
}, { immediate: true })

onUnmounted(() => {
  chart?.remove()
})

watch(() => props.series, render, { deep: false })

const hasHistory = computed(() => props.series.length > 0)

const sinceLabel = computed(() => {
  const first = props.stats?.firstAt
  return first ? `since ${first.slice(0, 10)}` : 'vs first snapshot'
})
</script>

<template>
  <section class="surface-1 p-4 sm:p-6">
    <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 mb-5">
      <h2 class="label-eyebrow">net worth history</h2>
      <div class="flex items-baseline gap-4 whitespace-nowrap">
        <span v-if="stats && stats.count > 0" class="font-mono text-xs text-[var(--paper-3)]">
          {{ stats.count }} snapshot{{ stats.count === 1 ? '' : 's' }}
        </span>
        <button
          class="tap font-mono text-xs uppercase tracking-[0.16em] text-[var(--paper-3)] hover:text-[var(--accent)] disabled:opacity-40 disabled:hover:text-[var(--paper-3)]"
          :disabled="capturing"
          @click="emit('capture')"
        >
          {{ capturing ? 'saving…' : 'save snapshot' }}
        </button>
      </div>
    </div>

    <div v-if="errorMessage" class="font-mono text-sm text-[var(--tape-down)] whitespace-pre-wrap">
      failed to load net worth history: {{ errorMessage }}
    </div>

    <div v-else-if="pending && !hasHistory" class="font-mono text-xs uppercase tracking-[0.18em] text-[var(--paper-3)]">
      loading net worth history…
    </div>

    <div v-else-if="!hasHistory" class="py-10 text-center space-y-2">
      <div class="font-mono text-sm text-[var(--paper-2)]">no snapshots yet</div>
      <div class="font-mono text-xs text-[var(--paper-3)]">
        the net worth line gains a point each day this page is opened — or save the first one now.
      </div>
    </div>

    <div v-else class="space-y-5">
      <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-x-4 gap-y-5">
        <StatTile label="change" :value="fmtPct(stats?.netWorthChangePct)" :sub="sinceLabel" :tone="pnlTone(stats?.netWorthChangePct)" />
        <StatTile label="largest fall" :value="fmtPct(stats?.largestNetWorthFallPct)" sub="from an earlier high" :tone="pnlTone(stats?.largestNetWorthFallPct)" />
        <StatTile label="1 day" :value="fmtPct(stats?.netWorthChangeByPeriodPct.d1)" :tone="pnlTone(stats?.netWorthChangeByPeriodPct.d1)" />
        <StatTile label="7 days" :value="fmtPct(stats?.netWorthChangeByPeriodPct.d7)" :tone="pnlTone(stats?.netWorthChangeByPeriodPct.d7)" />
        <StatTile label="30 days" :value="fmtPct(stats?.netWorthChangeByPeriodPct.d30)" :tone="pnlTone(stats?.netWorthChangeByPeriodPct.d30)" />
      </div>

      <p class="text-sm text-[var(--paper-2)]">
        Deposits and withdrawals are included, so these figures do not show how your investments did.
      </p>

      <div>
        <div ref="chartEl" class="w-full h-[220px]">
          <p v-if="failed" class="p-4 font-mono text-sm text-[var(--paper-3)]">chart could not load. reload the page.</p>
        </div>
        <div class="mt-2 flex items-center gap-5 font-mono text-[11px] uppercase tracking-[0.16em] text-[var(--paper-3)]">
          <span class="flex items-center gap-1.5">
            <span class="inline-block w-3 h-[2px]" :style="{ background: ACCENT }" /> net worth
          </span>
          <span class="flex items-center gap-1.5">
            <span class="inline-block w-3 h-[2px]" :style="{ background: CASH }" /> cash
          </span>
          <span v-if="stats?.currency" class="ml-auto">{{ stats.currency }} base</span>
        </div>
      </div>
    </div>

    <div v-if="message" class="mt-3 font-mono text-[11px] text-[var(--paper-3)] truncate">
      {{ message }}
    </div>
  </section>
</template>
