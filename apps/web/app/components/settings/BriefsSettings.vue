<script setup lang="ts">
import { computed, onActivated, reactive, ref, watch } from 'vue'
import { apiErrorMessage } from '~/lib/api-error'
import { DEFAULT_BRIEF_SETTINGS, MARKETS, type BriefSettings, type Market } from '../../../types/briefs'

const { data, pending, error, refresh } = useFetch<{ settings: BriefSettings; timezone: string }>('/api/settings/briefs', { key: 'brief-settings' })

type MarketChoice = 'held' | 'chosen'
const draft = reactive({
  ...DEFAULT_BRIEF_SETTINGS,
  kinds: { ...DEFAULT_BRIEF_SETTINGS.kinds },
  marketChoice: 'held' as MarketChoice,
  chosen: [] as Market[],
})

function load(s: BriefSettings) {
  draft.enabled = s.enabled
  draft.morningTime = s.morningTime
  draft.kinds = { ...s.kinds }
  draft.queueOrders = s.queueOrders
  draft.marketChoice = s.markets ? 'chosen' : 'held'
  draft.chosen = [...(s.markets ?? [])]
}
let visited = false
onActivated(() => {
  if (visited) void refresh()
  visited = true
})

const KINDS = [
  { key: 'morning', label: 'Morning', description: 'Every day at the time you set. Covers every holding, and may bring one new idea.' },
  { key: 'market_open', label: 'Market open', description: '20 minutes after each market opens.' },
  { key: 'midday', label: 'Midday', description: 'At the lunch break, or halfway through the session.' },
  { key: 'market_close', label: 'Market close', description: '20 minutes after each market closes.' },
  { key: 'event', label: 'Events', description: 'When a holding moves unusually, your investments drop sharply, or a US holding files with the SEC. At most 3 a day.' },
] as const
const MARKET_LABELS: Record<Market, string> = {
  US: 'United States', HK: 'Hong Kong', SG: 'Singapore', MY: 'Malaysia', CN: 'China', JP: 'Japan',
}
const marketItems = MARKETS.map(m => ({ label: MARKET_LABELS[m], value: m }))
const choiceItems = [{ label: 'Follow my holdings', value: 'held' }, { label: 'Choose markets', value: 'chosen' }]

const sessionBriefs = computed(() => draft.kinds.market_open || draft.kinds.midday || draft.kinds.market_close)
const timeValid = computed(() => /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.morningTime))
const marketsValid = computed(() => draft.marketChoice === 'held' || draft.chosen.length > 0)
const timeShown = computed(() => draft.enabled && draft.kinds.morning)
const marketsShown = computed(() => draft.enabled && sessionBriefs.value)
/** A field that is invalid but hidden cannot be corrected, so it keeps its saved value. */
const next = computed<BriefSettings>(() => {
  const saved = data.value?.settings ?? DEFAULT_BRIEF_SETTINGS
  const markets = draft.marketChoice === 'held' ? null : MARKETS.filter(m => draft.chosen.includes(m))
  return {
    enabled: draft.enabled,
    morningTime: timeValid.value || timeShown.value ? draft.morningTime : saved.morningTime,
    kinds: { ...draft.kinds },
    markets: marketsValid.value || marketsShown.value ? markets : saved.markets,
    queueOrders: draft.queueOrders,
  }
})

/** Field by field: the stored object may list its keys or markets in another order. */
const dirty = computed(() => {
  const s = data.value?.settings
  if (!s) return false
  const n = next.value
  return s.enabled !== n.enabled || s.morningTime !== n.morningTime || s.queueOrders !== n.queueOrders
    || KINDS.some(k => s.kinds[k.key] !== n.kinds[k.key])
    || [...(s.markets ?? ['held'])].sort().join() !== [...(n.markets ?? ['held'])].sort().join()
})
const canSave = computed(() => dirty.value && (timeValid.value || !timeShown.value) && (marketsValid.value || !marketsShown.value))

const saving = ref(false)
// Returning from Notifications refreshes the timezone without replacing the unsaved draft.
watch(data, (d, previous) => {
  if (d && (!previous || saving.value)) load(d.settings)
}, { immediate: true })
const saveMessage = ref<{ ok: boolean; text: string } | null>(null)
async function save() {
  if (!canSave.value) return
  saving.value = true
  saveMessage.value = null
  try {
    await $fetch('/api/settings/briefs', { method: 'PUT', body: next.value })
    await refresh()
    saveMessage.value = { ok: true, text: 'saved' }
  }
  catch (e) {
    saveMessage.value = { ok: false, text: apiErrorMessage(e, 'save failed') }
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="space-y-8">
    <PageState v-if="pending && !data" kind="loading" message="loading brief settings…" class="text-sm!" />
    <PageState v-else-if="error" kind="error" :message="`brief settings failed to load: ${error.message}`" class="text-sm!" @retry="refresh()" />

    <template v-else-if="data">
      <fieldset :disabled="saving" class="space-y-8 min-w-0">
        <section class="surface-1 p-4 flex items-start justify-between gap-4">
          <div class="min-w-0">
            <h2 class="text-[var(--paper-0)]">Write briefs</h2>
            <p class="text-sm leading-relaxed text-[var(--paper-2)] mt-1">
              An analyst reads your holdings, prices, news and filings, and says what matters. A buy, add, trim or sell is shown only when a research debate agrees, so briefs can start up to 5 debates a day. Each brief uses the agent set for the Briefs job.
            </p>
          </div>
          <USwitch v-model="draft.enabled" aria-label="Write briefs" class="shrink-0 mt-1" />
        </section>

        <template v-if="draft.enabled">
          <section class="space-y-3">
            <h2 class="settings-heading">which briefs</h2>
            <ul class="surface-1 divide-y divide-[var(--ink-line)]">
              <li v-for="k in KINDS" :key="k.key" class="p-4 space-y-4">
                <div class="flex items-start justify-between gap-4">
                  <div class="min-w-0">
                    <span class="text-[var(--paper-0)]">{{ k.label }}</span>
                    <p class="text-sm leading-relaxed text-[var(--paper-2)] mt-1">{{ k.description }}</p>
                  </div>
                  <USwitch v-model="draft.kinds[k.key]" :aria-label="`${k.label} brief`" class="shrink-0 mt-1" />
                </div>
                <div v-if="k.key === 'morning' && timeShown" class="space-y-2">
                  <UFormField label="Morning time" :error="timeValid ? false : 'enter a time'">
                    <UInput v-model="draft.morningTime" type="time" size="md" class="w-40" :ui="{ base: 'font-mono' }" />
                  </UFormField>
                  <p class="text-sm leading-relaxed text-[var(--paper-2)]">
                    In {{ data.timezone }}.
                    <NuxtLink to="/settings?tab=notifications" class="text-[var(--accent)] underline underline-offset-2">Change timezone</NuxtLink>
                  </p>
                </div>
              </li>
            </ul>
          </section>

          <section v-if="marketsShown" class="space-y-3">
            <h2 class="settings-heading">markets</h2>
            <div class="surface-1 p-4 space-y-4">
              <p class="text-sm leading-relaxed text-[var(--paper-2)]">For the open, midday and close briefs.</p>
              <URadioGroup v-model="draft.marketChoice" :items="choiceItems" size="md" aria-label="Markets" />
              <UFormField v-if="draft.marketChoice === 'chosen'" :error="marketsValid ? false : 'pick at least one market'">
                <UCheckboxGroup v-model="draft.chosen" :items="marketItems" size="md" aria-label="Chosen markets" />
              </UFormField>
            </div>
          </section>

          <section class="space-y-3">
            <h2 class="settings-heading">orders</h2>
            <div class="surface-1 p-4 flex items-start justify-between gap-4">
              <div class="min-w-0">
                <span class="text-[var(--paper-0)]">Queue orders for approval</span>
                <p class="text-sm leading-relaxed text-[var(--paper-2)] mt-1">
                  A call to buy, add, trim or sell may put an order under Orders → Approvals. Nothing is placed until you approve it.
                </p>
              </div>
              <USwitch v-model="draft.queueOrders" aria-label="Queue orders for approval" class="shrink-0 mt-1" />
            </div>
          </section>
        </template>
      </fieldset>

      <div class="flex flex-wrap items-center justify-end gap-3">
        <span v-if="saveMessage && !dirty" class="text-sm" :class="saveMessage.ok ? 'text-[var(--tape-up)]' : 'text-[var(--tape-down)]'">{{ saveMessage.text }}</span>
        <span v-else-if="saveMessage && !saveMessage.ok" class="text-sm text-[var(--tape-down)] break-words" role="alert">{{ saveMessage.text }}</span>
        <UButton label="save" size="md" class="tap" :disabled="!canSave" :loading="saving" @click="save" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.settings-heading {
  font-family: var(--font-mono);
  font-size: 0.875rem;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--paper-3);
}
</style>
