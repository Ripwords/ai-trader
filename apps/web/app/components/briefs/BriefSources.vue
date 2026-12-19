<script setup lang="ts">
import { computed } from 'vue'
import { safeHref } from '../../../server/lib/briefs/present'
import type { BriefSource } from '../../../types/briefs'
import { formatInZone } from '../../../types/zoned-time'

const props = defineProps<{ ids: string[]; sources: BriefSource[]; timezone: string }>()

const cited = computed(() => props.ids.flatMap((id) => {
  const source = props.sources.find(s => s.id === id)
  if (!source) return []
  return [{
    id,
    title: source.title,
    href: safeHref(source.url),
    publisher: source.publisher ?? (source.kind === 'filing' ? 'filing' : source.kind === 'data' ? 'market data' : 'unknown publisher'),
    time: source.publishedAt ? formatInZone(source.publishedAt, props.timezone) : `first seen ${formatInZone(source.firstSeenAt, props.timezone)}`,
  }]
}))
</script>

<template>
  <ul v-if="cited.length > 0" class="space-y-1.5 text-sm" aria-label="sources">
    <li v-for="s in cited" :key="s.id" class="break-words text-[var(--paper-2)]">
      <a v-if="s.href" :href="s.href" target="_blank" rel="noopener noreferrer" class="text-[var(--accent)] underline underline-offset-2 hover:text-[var(--paper-0)]">{{ s.title }}</a>
      <span v-else class="text-[var(--paper-1)]">{{ s.title }}</span>
      · {{ s.publisher }} · {{ s.time }}
    </li>
  </ul>
</template>
