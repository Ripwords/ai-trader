<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import BriefProgress from './BriefProgress.vue'
import type { BriefSettings } from '../../../types/briefs'
import type { BriefDetail } from '../../../server/lib/briefs/read'
import { useVisiblePoll } from '~/composables/useVisiblePoll'
import { briefProgress, detailPollMs, progressNews } from '~/utils/briefs-view'

const props = defineProps<{ id: string }>()

const { data: brief, error, refresh } = useFetch<BriefDetail & { timezone: string }>(() => `/api/briefs/${props.id}`)
const { data: setup } = useNuxtData<{ settings: BriefSettings }>('brief-settings')
useVisiblePoll(refresh, () => {
  const settings = setup.value?.settings
  return detailPollMs(brief.value, error.value?.statusCode, !settings || (settings.enabled && settings.queueOrders))
})

const inProgress = computed(() => !!brief.value && briefProgress(brief.value, brief.value.timezone) !== null)
const news = ref('')
watch(brief, (now, before) => {
  const said = now && before && progressNews(before, now)
  if (said) news.value = said
})
</script>

<template>
  <p class="sr-only" role="status">{{ news }}</p>
  <BriefProgress v-if="brief && inProgress" :brief="brief" :timezone="brief.timezone" />
  <BriefReader v-else-if="brief" :brief="brief" />
  <PageState v-else-if="error?.statusCode === 404" kind="empty" message="there is no brief at this address." class="text-sm!" />
  <PageState v-else-if="error" kind="error" :message="`the brief failed to load: ${error.statusMessage ?? error.message}`" class="text-sm!" @retry="refresh()" />
  <PageState v-else kind="loading" message="loading the brief…" class="text-sm!" />
</template>
