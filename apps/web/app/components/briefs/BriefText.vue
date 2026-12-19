<script setup lang="ts">
import { computed, ref } from 'vue'

/** Text longer than `limit` characters starts clamped. Briefs written before 2026-12-20 had far longer texts. */
const props = defineProps<{ text: string; limit: number }>()

const long = computed(() => props.text.length > props.limit)
const open = ref(false)
</script>

<template>
  <div class="min-w-0">
    <p class="leading-relaxed break-words" :class="long && !open ? 'line-clamp-4 sm:line-clamp-2' : undefined">{{ text }}</p>
    <button v-if="long" type="button" class="py-3 text-sm text-[var(--accent)] underline underline-offset-2 cursor-pointer" :aria-expanded="open" @click="open = !open">
      {{ open ? 'show less' : 'read all' }}
    </button>
  </div>
</template>
