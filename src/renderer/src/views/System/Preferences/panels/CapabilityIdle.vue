<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CapabilityKind, IdleAction, IdleView } from '@core/shared/capabilityIdle'
import { manageIdle } from '@renderer/api/capabilityIdle'
import AppButton from '@renderer/components/AppButton.vue'
import AppSwitch from '@renderer/components/AppSwitch.vue'

const props = defineProps<{ kind: CapabilityKind }>()
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const view = ref<IdleView>()
const busy = ref(false)
const error = ref('')

async function refresh(action?: IdleAction): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    view.value = await manageIdle(props.kind, action)
    if (action) emit('changed')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = false
  }
}
const reload = (): void => {
  void refresh()
}
onMounted(() => {
  reload()
  window.addEventListener('focus', reload)
})
onUnmounted(() => window.removeEventListener('focus', reload))
</script>

<template>
  <section v-if="kind === 'mcp' || view?.rows.length || error" class="idle">
    <h4 class="title">{{ t('capabilityIdle.title') }}</h4>
    <div v-if="kind === 'mcp'" class="item">
      <span class="label">{{ t('capabilityIdle.auto') }}</span>
      <AppSwitch
        :checked="view?.auto"
        :disabled="busy || !view"
        :aria-label="t('capabilityIdle.auto')"
        @update:checked="(enabled) => refresh({ action: 'auto', enabled })"
      />
    </div>
    <div v-for="row in view?.rows" :key="row.id" class="item">
      <span class="info">
        <span class="label">
          {{ row.id }} ·
          {{
            t(
              row.disabled === 'auto'
                ? 'capabilityIdle.autoOff'
                : row.disabled
                  ? 'capabilityIdle.off'
                  : row.kept
                    ? 'capabilityIdle.kept'
                    : 'capabilityIdle.unused'
            )
          }}
        </span>
        <small>{{
          t(row.lastUsed ? 'capabilityIdle.last' : 'capabilityIdle.never', {
            date: new Date(row.lastUsed ?? row.since).toLocaleDateString(locale)
          })
        }}</small>
      </span>
      <span class="actions">
        <AppButton
          v-if="row.disabled"
          :disabled="busy"
          @click="refresh({ action: 'restore', id: row.id })"
        >
          {{ t('capabilityIdle.restore') }}
        </AppButton>
        <template v-else>
          <AppButton
            :disabled="busy"
            @click="refresh({ action: row.kept ? 'unkeep' : 'keep', id: row.id })"
          >
            {{ t(row.kept ? 'capabilityIdle.unkeep' : 'capabilityIdle.keep') }}
          </AppButton>
          <AppButton
            v-if="!row.kept"
            :disabled="busy"
            @click="refresh({ action: 'disable', id: row.id })"
          >
            {{ t('capabilityIdle.disable') }}
          </AppButton>
        </template>
      </span>
    </div>
    <div v-if="error" class="item error" role="alert">
      <span>{{ t('capabilityIdle.failed') }} {{ error }}</span>
      <AppButton :disabled="busy" @click="reload">{{ t('capabilityIdle.retry') }}</AppButton>
    </div>
  </section>
</template>

<style scoped>
/* 和设置页其它分节同一套：带下划线的分节标题，左文字右控件的行 */
.idle {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.title {
  margin: 0;
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--color-border-subtle);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  color: var(--color-text-primary);
  letter-spacing: 0.02em;
}

.item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}

.info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.label {
  font-size: var(--font-size-sm);
  color: var(--color-text-primary);
}

small {
  font-size: 12px;
  color: var(--color-text-muted);
}

.actions {
  flex: none;
  display: flex;
  gap: var(--space-2);
}

.error {
  font-size: 12px;
  color: var(--color-danger-text);
}
</style>
