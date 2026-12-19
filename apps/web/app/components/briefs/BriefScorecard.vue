<script setup lang="ts">
import { computed } from 'vue'
import { ACTION_LABELS } from '../../../server/lib/briefs/present'
import type { ScorecardView } from '../../../server/lib/briefs/read'
import { verdictNote } from '~/utils/briefs-view'
import { fmtCurrency } from '~/utils/portfolio-view'

const props = defineProps<{ card: ScorecardView; timezone: string }>()

type Tally = Pick<ScorecardView, 'total' | 'right' | 'wrong' | 'flat' | 'ratePct'>

const note = computed(() => verdictNote(props.card, props.timezone, new Date()))
const judged = computed(() => props.card.total + (props.card.byAction.hold?.total ?? 0))
const rows = computed(() => {
  const of = (label: string, t: Tally | undefined) => (t && t.total > 0 ? [{ label, ...t }] : [])
  const { byAction } = props.card
  return [
    ...of('All buy, add, trim and sell calls', props.card),
    ...(['buy', 'add', 'trim', 'sell'] as const).flatMap(a => of(ACTION_LABELS[a], byAction[a])),
    ...of('Hold, counted on its own', byAction.hold),
  ]
})
const worth = (value: number, currency: string) => `${value > 0 ? '+' : ''}${fmtCurrency(value, currency)}`
</script>

<template>
  <div class="space-y-8">
    <p v-if="note" class="surface-1 p-4 text-sm leading-relaxed text-[var(--paper-1)]">{{ note }}</p>

    <section v-if="judged > 0" class="space-y-3">
      <h2 class="card-heading">verdicts</h2>
      <ul class="surface-1 divide-y divide-[var(--ink-line)]">
        <li v-for="r in rows" :key="r.label" class="p-4 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <span class="min-w-0 text-sm text-[var(--paper-0)]">{{ r.label }}</span>
          <span class="font-mono text-sm text-[var(--paper-1)]">
            {{ r.right }} right · {{ r.wrong }} wrong · {{ r.flat }} flat<template v-if="r.ratePct !== null"> · {{ r.ratePct.toFixed(0) }}% right</template>
          </span>
        </li>
      </ul>
      <p class="text-sm leading-relaxed text-[var(--paper-2)]">
        A buy or add is right when it beats its market by more than 2 points after 126 sessions, and wrong when it trails by more than 2. Trim and sell are the reverse. A hold is wrong only when it trails by more than 10.
      </p>
    </section>

    <p v-if="card.ungraded > 0" class="surface-1 p-4 text-sm leading-relaxed text-[var(--paper-1)]">
      {{ card.ungraded }} {{ card.ungraded === 1 ? 'call is' : 'calls are' }} old enough for a verdict but {{ card.ungraded === 1 ? 'has' : 'have' }} no verdict recorded, most often because prices were missing. {{ card.ungraded === 1 ? 'It is' : 'They are' }} not in the counts.
    </p>

    <section v-if="card.worth.length > 0" class="space-y-3">
      <h2 class="card-heading">what following the calls was worth</h2>
      <ul class="surface-1 divide-y divide-[var(--ink-line)]">
        <li v-for="w in card.worth" :key="w.currency" class="p-4 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <span class="min-w-0 text-sm text-[var(--paper-0)]">{{ w.calls }} sized {{ w.calls === 1 ? 'call' : 'calls' }} in {{ w.currency }}</span>
          <span class="font-mono text-sm text-[var(--paper-1)]">{{ worth(w.value, w.currency) }}</span>
        </li>
      </ul>
      <p class="text-sm leading-relaxed text-[var(--paper-2)]">
        Compared with doing nothing, over the 126 sessions after each call that had a share count. It covers every such call, whether or not you acted on it, before fees and tax.
      </p>
    </section>
  </div>
</template>

<style scoped>
.card-heading {
  font-family: var(--font-mono);
  font-size: 0.875rem;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--paper-3);
}
</style>
