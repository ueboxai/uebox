<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { PhImage, PhX, PhPause, PhPlay, PhArrowClockwise } from '@phosphor-icons/vue'
import AppButton from '@renderer/components/AppButton.vue'
import AppModal from '@renderer/components/AppModal.vue'
import { discoveryAPI, discoveryError } from '@renderer/api/assetDiscovery'
import {
  parseAssetQuery,
  type DiscoveryStatus,
  type IndexAction
} from '@core/shared/assetDiscovery'

const props = defineProps<{ vault: string; keyword: string; reference: string; summary: string }>()
const emit = defineEmits<{
  clear: []
  refresh: []
  pick: [file: File]
  remove: [raw: string]
}>()
const { t } = useI18n()
const status = ref<DiscoveryStatus>()
const error = ref('')
const setup = ref(false)
const fileInput = ref<HTMLInputElement>()
const working = ref(false)
const conditions = computed(() => parseAssetQuery(props.keyword.normalize('NFKC')).constraints)
let timer: ReturnType<typeof setTimeout> | undefined
let active = true
let epoch = 0
let refreshed = 0
async function update(action: IndexAction = 'status'): Promise<void> {
  clearTimeout(timer)
  const token = ++epoch
  working.value = true
  try {
    const next = await discoveryAPI.status(props.vault, action)
    if (!active || token !== epoch) return
    const prev = status.value
    status.value = next
    error.value = next.error ? discoveryError(next.error) : ''
    const firstImages = prev && prev.images === 0 && next.images > 0
    const progressed = prev && next.pending < prev.pending && Date.now() - refreshed > 15000
    if (
      firstImages ||
      progressed ||
      (prev?.pending && next.pending === 0) ||
      action === 'disable' ||
      action === 'enable'
    ) {
      refreshed = Date.now()
      emit('refresh')
    }
    if (next.running) timer = setTimeout(() => void update(), 2000)
  } catch (e) {
    if (token === epoch) error.value = discoveryError(e)
  } finally {
    if (token === epoch) working.value = false
  }
}
function openSettings(): void {
  setup.value = true
  void update()
}
function onPick(): void {
  const file = fileInput.value?.files?.[0]
  if (file) emit('pick', file)
  if (fileInput.value) fileInput.value.value = ''
}
onMounted(() => void update())
onBeforeUnmount(() => {
  active = false
  clearTimeout(timer)
})
defineExpose({ update })
</script>

<template>
  <section class="discover" :aria-label="t('assetDiscovery.title')">
    <input
      ref="fileInput"
      hidden
      type="file"
      accept="image/png,image/jpeg,image/webp"
      @change="onPick"
    />
    <AppButton size="small" variant="soft" @click="fileInput?.click()">
      <PhImage />{{ t('assetDiscovery.byImage') }}
    </AppButton>
    <AppButton v-if="reference" size="small" :title="reference" @click="emit('clear')">
      <span class="reference">{{ reference }}</span
      ><PhX />
    </AppButton>
    <AppButton
      v-for="(c, i) in conditions"
      :key="i"
      size="small"
      variant="soft"
      :title="t('assetDiscovery.remove')"
      @click="emit('remove', c.raw)"
    >
      {{ c.raw }}<PhX />
    </AppButton>
    <span v-if="summary" role="status">{{ summary }}</span>
    <span v-if="error" role="alert">{{ t(error) }}</span>
    <div class="right">
      <AppButton size="small" variant="text" @click="openSettings">
        {{
          status?.pending
            ? t('assetDiscovery.pending', { n: status.pending })
            : t('assetDiscovery.index')
        }}
        ·
        {{
          status?.visual
            ? t('assetDiscovery.imageCount', { n: status.images })
            : t('assetDiscovery.enable')
        }}
      </AppButton>
      <AppButton
        v-if="status?.pending"
        size="small"
        variant="text"
        :disabled="working"
        :title="t(status.running ? 'assetDiscovery.pause' : 'assetDiscovery.resume')"
        @click="update(status.running ? 'pause' : 'resume')"
      >
        <PhPause v-if="status.running" /><PhPlay v-else />
      </AppButton>
    </div>
    <AppModal v-model:open="setup" :title="t('assetDiscovery.index')" hide-footer>
      <div class="settings">
        <p>{{ t('assetDiscovery.explain') }}</p>
        <p v-if="status">{{ t('assetDiscovery.coverage', { ...status }) }}</p>
        <p v-if="status && !status.installed">{{ t('assetDiscovery.modelMissing') }}</p>
        <p v-if="error" role="alert">{{ t(error) }}</p>
        <div class="actions">
          <AppButton
            :disabled="working || !status || (!status.installed && !status.visual)"
            variant="primary"
            @click="update(status?.visual ? 'disable' : 'enable')"
          >
            {{ t(status?.visual ? 'assetDiscovery.disable' : 'assetDiscovery.enable') }}
          </AppButton>
          <AppButton :disabled="working" @click="update('rebuild')"
            ><PhArrowClockwise />{{ t('assetDiscovery.rebuild') }}</AppButton
          >
        </div>
      </div>
    </AppModal>
  </section>
</template>
<style scoped>
.discover,
.right,
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.discover {
  flex-shrink: 0;
  padding: var(--space-2) var(--space-4);
  border-bottom: 1px solid var(--color-border);
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
}
.right {
  margin-left: auto;
}
.reference {
  max-width: 16em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings {
  display: grid;
  gap: var(--space-3);
  line-height: 1.6;
}
.settings p {
  margin: 0;
}
[role='alert'] {
  color: var(--color-danger-text);
}
</style>
