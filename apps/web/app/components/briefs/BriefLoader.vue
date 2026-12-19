<script setup lang="ts">
import type { BriefSettings } from '../../../types/briefs'
import type { BriefDetail } from '../../../server/lib/briefs/read'
import { useVisiblePoll } from '~/composables/useVisiblePoll'
import { detailPollMs } from '~/utils/briefs-view'

const props = defineProps<{ id: string }>()

const { data: brief, error, refresh } = useFetch<BriefDetail & { timezone: string }>(() => `/api/briefs/${props.id}`)
const { data: setup } = useNuxtData<{ settings: BriefSettings }>('brief-settings')
useVisiblePoll(refresh, () => {
  const settings = setup.value?.settings
  return detailPollMs(brief.value, error.value?.statusCode, !settings || (settings.enabled && settings.queueOrders))
})
</script>

<template>
  <BriefReader v-if="brief" :brief="brief" />
  <PageState v-else-if="error?.statusCode === 404" kind="empty" message="there is no brief at this address." class="text-sm!" />
  <PageState v-else-if="error" kind="error" :message="`the brief failed to load: ${error.statusMessage ?? error.message}`" class="text-sm!" @retry="refresh()" />
  <PageState v-else kind="loading" message="loading the brief…" class="text-sm!" />
</template>
