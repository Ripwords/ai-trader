<script setup lang="ts">
/* macrostructure: page header with run-now, tabs (briefs: latest brief, earlier ones beside it on wide screens; scorecard) · design-system: design.md */
import { apiErrorMessage } from '~/lib/api-error'
import { useVisiblePoll } from '~/composables/useVisiblePoll'
import { BRIEFS_TABS, listPollMs, parseBriefsTab, progressNews, SCORECARD_POLL_MS, statusNote, type BriefsTab } from '~/utils/briefs-view'
import { BRIEFS_PER_PAGE, formatLocalDate } from '../../../server/lib/briefs/present'
import type { BriefPage, ScorecardView } from '../../../server/lib/briefs/read'
import type { BriefKind, BriefSettings } from '../../../types/briefs'

definePageMeta({ section: 'briefs' })
useHead({ title: 'briefs' })

const KIND_LABELS: Record<BriefKind, string> = {
  morning: 'morning', market_open: 'market open', midday: 'midday', market_close: 'market close', event: 'events',
}

const route = useRoute()
const router = useRouter()
const toast = useToast()

const tab = computed<BriefsTab>({
  get: () => parseBriefsTab(route.query.tab),
  set: (value) => { void router.replace({ query: { ...route.query, tab: value === 'briefs' ? undefined : value } }) },
})
const tabItems = BRIEFS_TABS.map(t => ({ label: t.label, value: t.value }))

const page = ref(1)
const ALL = 'all'
const kind = ref<BriefKind | typeof ALL>(ALL)
watch(kind, () => { page.value = 1 })

const { data: list, error, refresh } = useFetch<BriefPage & { timezone: string }>('/api/briefs', {
  key: 'briefs',
  query: computed(() => ({ page: page.value, kind: kind.value === ALL ? undefined : kind.value })),
})
const { data: setup, error: setupError } = useFetch<{ settings: BriefSettings; timezone: string }>('/api/settings/briefs', { key: 'brief-settings' })
const { data: card, error: cardError, refresh: refreshCard } = useLazyFetch<ScorecardView>('/api/briefs/scorecard', { server: false })

const enabled = computed(() => setup.value?.settings.enabled ?? true)
// With briefs off nothing claims a waiting one, so it would say "waiting" forever. One already written is still checked and published.
const history = computed(() => (list.value?.briefs ?? []).map(b =>
  !enabled.value && b.status === 'pending' ? { ...b, paused: true } : b))
const active = computed(() => (list.value?.active ?? []).filter(b => enabled.value || b.status !== 'pending'))
useVisiblePoll(refresh, () => tab.value === 'briefs' ? listPollMs(active.value.length > 0) : null)
useVisiblePoll(refreshCard, () => tab.value === 'scorecard' ? SCORECARD_POLL_MS : null)
watch(tab, (t) => { void (t === 'briefs' ? refresh() : refreshCard()) })
const kindItems = computed(() => [
  { label: 'all briefs', value: ALL },
  ...(list.value?.kinds ?? []).map(k => ({ label: KIND_LABELS[k], value: k })),
])
const morning = computed(() => active.value.find(b => b.kind === 'morning'))
const firstUse = computed(() => !!list.value && !list.value.latestId && active.value.length === 0)

const showsList = computed(() => !!list.value && (list.value.total > 1 || (list.value.total > 0 && !list.value.latestId) || kind.value !== ALL))

const news = ref('')
watch(active, (now, before) => {
  const latestId = list.value?.latestId
  const said = before.flatMap((was) => {
    const is = [...now, ...history.value].find(b => b.id === was.id) ?? (was.id === latestId ? { ...was, status: 'complete' as const } : was)
    return progressNews(was, is) ?? []
  })
  if (said.length > 0) news.value = said.join(' ')
})

async function showProgress() {
  await nextTick()
  const panel = morning.value && document.getElementById(`progress-${morning.value.id}`)
  panel?.scrollIntoView({ block: 'nearest' })
  panel?.focus({ preventScroll: true })
}

const starting = ref(false)
async function runNow() {
  starting.value = true
  try {
    const { added } = await $fetch<{ id: string; added: boolean }>('/api/briefs/run', { method: 'POST' })
    await refresh()
    if (morning.value) await showProgress()
    else if (!added && list.value) {
      toast.add({ title: 'The brief in progress has just ended', description: 'Press again for a new one.' })
    }
  }
  catch (e) {
    toast.add({ title: 'Could not start a brief', description: apiErrorMessage(e, 'request failed'), color: 'error' })
  }
  finally {
    starting.value = false
  }
}
</script>

<template>
  <div class="flex-1 flex flex-col min-w-0">
    <PageHeader>
      <template #lead>
        <span>briefs</span>
      </template>
      <template v-if="tab === 'briefs' && enabled && list && !firstUse" #actions>
        <UButton v-if="morning" label="brief in progress" size="md" color="neutral" variant="outline" @click="showProgress" />
        <UButton v-else label="run morning brief" size="md" :loading="starting" @click="runNow" />
      </template>
    </PageHeader>

    <main class="flex-1 min-h-0 overflow-y-auto scroll-hidden">
      <p class="sr-only" role="status">{{ news }}</p>
      <div class="max-w-6xl mx-auto page-pad space-y-6">
        <UTabs v-model="tab" :items="tabItems" :content="false" variant="link" />

        <template v-if="tab === 'briefs'">
          <PageState v-if="error && !list" kind="error" :message="`briefs failed to load: ${error.message}`" class="text-sm!" @retry="refresh()" />
          <PageState v-else-if="!list" kind="loading" message="loading briefs…" class="text-sm!" />

          <template v-else>
            <BriefProgress v-for="b in active" :id="`progress-${b.id}`" :key="b.id" :brief="b" :timezone="list.timezone" />
            <p v-if="list.failedMorning" class="surface-1 p-4 text-sm leading-relaxed text-[var(--tape-down)] break-words" role="alert">
              The morning brief of {{ formatLocalDate(list.failedMorning.localDate) }} was not delivered. {{ statusNote(list.failedMorning) }}
            </p>
            <div v-if="!enabled" class="surface-1 p-4 flex flex-wrap items-center justify-between gap-3">
              <p class="min-w-0 text-sm text-[var(--paper-1)]">Briefs are turned off, so no new ones are written.</p>
              <UButton to="/settings?tab=briefs" label="open brief settings" size="md" />
            </div>

            <div v-else-if="firstUse" class="surface-1 p-6 space-y-4">
              <div class="space-y-2">
                <h1 class="text-lg text-[var(--paper-0)]">No brief yet</h1>
                <p class="text-sm leading-relaxed text-[var(--paper-2)]">
                  A brief says what changed for your holdings, what it means, and which calls need a decision.
                  <template v-if="setup?.settings.kinds.morning">The next morning brief is due at <span class="font-mono">{{ setup.settings.morningTime }}</span> ({{ setup.timezone }}).</template>
                </p>
              </div>
              <UButton label="run a morning brief now" size="md" :loading="starting" @click="runNow" />
            </div>
            <PageState v-if="setupError" kind="error" message="brief settings failed to load" class="text-sm!" />

            <!-- Beside the brief from 1024 px up, under all of it below that. -->
            <a v-if="list.latestId && showsList" href="#all-briefs" class="lg:hidden inline-block text-sm text-[var(--accent)] underline underline-offset-2">all briefs</a>

            <div class="grid gap-8" :class="list.latestId ? 'lg:grid-cols-[minmax(0,1fr)_20rem]' : ''">
              <BriefLoader v-if="list.latestId" :id="list.latestId" />
              <section v-if="showsList" class="space-y-3 min-w-0" aria-labelledby="all-briefs">
                <h2 id="all-briefs" class="font-mono text-sm uppercase tracking-[0.1em] text-[var(--paper-3)]">all briefs</h2>
                <USelect v-if="kindItems.length > 2" v-model="kind" :items="kindItems" size="md" class="w-full" aria-label="show" />
                <BriefList v-if="list.briefs.length > 0" :briefs="history" :current-id="list.latestId" />
                <p v-else class="text-sm text-[var(--paper-2)]">None of this kind.</p>
                <div v-if="list.total > BRIEFS_PER_PAGE" class="flex flex-wrap items-center gap-3">
                  <UPagination v-model:page="page" :total="list.total" :items-per-page="BRIEFS_PER_PAGE" :sibling-count="0" size="md" />
                  <p class="text-sm text-[var(--paper-2)]">page {{ page }} of {{ Math.ceil(list.total / BRIEFS_PER_PAGE) }}</p>
                </div>
              </section>
            </div>
          </template>
        </template>

        <template v-else>
          <PageState v-if="cardError && !card" kind="error" :message="`the scorecard failed to load: ${cardError.message}`" class="text-sm!" @retry="refreshCard()" />
          <PageState v-else-if="!card" kind="loading" message="loading the scorecard…" class="text-sm!" />
          <BriefScorecard v-else :card="card" :timezone="list?.timezone ?? 'UTC'" class="max-w-3xl" />
        </template>
      </div>
    </main>
  </div>
</template>
