<script setup lang="ts">
import { computed, ref } from 'vue'

/** Same limit as the reject route. */
const MAX_CHARS = 300

defineProps<{ order: string }>()
/** The reason, possibly blank. Closing any other way rejects nothing. */
const emit = defineEmits<{ close: [reason: string | null] }>()

const reason = ref('')
const trimmed = computed(() => reason.value.trim())
</script>

<template>
  <UModal
    title="Reject this order?"
    :description="order"
    :close="{ onClick: () => emit('close', null) }"
    :ui="{ footer: 'justify-end' }"
  >
    <template #body>
      <UFormField label="Why? (optional)" :help="`${trimmed.length} of ${MAX_CHARS} characters. Kept with the order.`">
        <UTextarea v-model="reason" :rows="3" autoresize autofocus size="md" :maxlength="MAX_CHARS" class="w-full" />
      </UFormField>
    </template>
    <template #footer>
      <UButton label="cancel" color="neutral" variant="outline" size="md" @click="emit('close', null)" />
      <UButton label="reject order" color="error" size="md" @click="emit('close', trimmed)" />
    </template>
  </UModal>
</template>
