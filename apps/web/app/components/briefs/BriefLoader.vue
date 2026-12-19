<script setup lang="ts">
import type { BriefDetail } from '../../../server/lib/briefs/read'
import { useVisiblePoll } from '~/composables/useVisiblePoll'

const props = defineProps<{ id: string }>()

const { data: brief, error, refresh } = useFetch<BriefDetail & { timezone: string }>(() => `/api/briefs/${props.id}`)
// An order for a call is queued minutes after the brief, and a running brief finishes.
useVisiblePoll(refresh, 30_000)
</script>

<template>
  <BriefReader v-if="brief" :brief="brief" />
  <PageState v-else-if="error?.statusCode === 404" kind="empty" message="there is no brief at this address." class="text-sm!" />
  <PageState v-else-if="error" kind="error" :message="`the brief failed to load: ${error.statusMessage ?? error.message}`" class="text-sm!" @retry="refresh()" />
  <PageState v-else kind="loading" message="loading the brief…" class="text-sm!" />
</template>
