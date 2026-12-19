<script setup lang="ts">
defineProps<{ query: string; current: boolean }>()
const emit = defineEmits<{ confirm: [text: string] }>()

// A click turns model output into user text, which can also authorize a real order.
const orderPhrase = /\bLIVE\s+(?:PLACE|MODIFY|CANCEL)\s/
</script>

<template>
  <div class="surface-1 min-w-0 max-w-full space-y-3 rounded-md p-4 text-base text-[var(--paper-1)]">
    <p>This is not about money or markets, so it uses your search allowance only if you say so.</p>
    <p class="font-medium text-[var(--paper-0)] [overflow-wrap:anywhere]">{{ query }}</p>
    <button
      v-if="current && !orderPhrase.test(query.toUpperCase())"
      type="button"
      class="min-h-11 rounded-md bg-[var(--accent)] px-4 font-medium text-[var(--ink-0)] hover:bg-[var(--color-brand-600)] focus-visible:outline-2 focus-visible:outline-offset-2"
      @click="emit('confirm', `Yes, search the web for: ${query}`)"
    >
      search the web
    </button>
  </div>
</template>
