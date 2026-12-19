<script setup lang="ts">
import { briefTitle, formatLocalDate } from '../../../server/lib/briefs/present'
import type { BriefListItem } from '../../../server/lib/briefs/read'
import { statusNote } from '~/utils/briefs-view'

defineProps<{ briefs: BriefListItem[]; currentId: string | null }>()
</script>

<template>
  <ul class="surface-1 divide-y divide-[var(--ink-line)]">
    <li v-for="b in briefs" :key="b.id">
      <NuxtLink :to="`/briefs/${b.id}`" class="block p-4 space-y-1 hover:bg-[var(--ink-2)]" :aria-current="b.id === currentId ? 'true' : undefined">
        <span class="block text-sm text-[var(--paper-2)]">{{ briefTitle(b.kind, b.market) }} · {{ formatLocalDate(b.localDate) }}</span>
        <span v-if="b.headline" class="block text-sm leading-relaxed text-[var(--paper-0)] break-words">{{ b.headline }}</span>
        <span v-else class="block text-sm leading-relaxed text-[var(--paper-1)] break-words">{{ statusNote(b) }}</span>
        <span v-if="b.decisions > 0 || b.id === currentId" class="block text-sm text-[var(--accent)]">
          {{ [b.decisions > 0 ? `${b.decisions} to decide` : '', b.id === currentId ? 'shown here' : ''].filter(Boolean).join(' · ') }}
        </span>
      </NuxtLink>
    </li>
  </ul>
</template>
