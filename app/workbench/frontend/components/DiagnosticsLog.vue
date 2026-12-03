<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import type { DiagnosticEntry } from '../../shared/diagnostics';
import { useWorkspace } from '../lib/workspace';
import { messageOf } from '../lib/workspaceLibrary';
import Icon from './Icon.vue';

const workspace = useWorkspace();
const sourceLabels: Record<DiagnosticEntry['source'], string> = {
  http: '接口请求', frontend: '前端界面', download: '下载任务', translation: '翻译任务',
};
const levelLabels = { all: '全部', error: '错误', warning: '警告' } as const;
const level = ref<keyof typeof levelLabels>('all');
const history = ref(false);
const expanded = ref(false);
const loading = ref(false);
const error = ref('');
const entries = shallowRef<DiagnosticEntry[]>([]);
const verifiedCount = computed(() => entries.value.filter(entry => entry.review?.state === 'verified').length);
const visibleEntries = computed(() => entries.value.filter(entry =>
  (entry.review?.state === 'verified') === history.value && (level.value === 'all' || entry.level === level.value)));

function isEntry(value: unknown): value is DiagnosticEntry {
  if (!value || typeof value !== 'object') return false;
  const { id, createdAt, level, source, context, status, message, review } = value as Partial<DiagnosticEntry>;
  if (review !== undefined && (!review || typeof review.summary !== 'string' || typeof review.checkedAt !== 'string' ||
      typeof review.evidence !== 'string' || !['verified', 'pending'].includes(review.state))) return false;
  return typeof id === 'string' && (createdAt === null || typeof createdAt === 'string') &&
    (level === 'error' || level === 'warning') && typeof source === 'string' && Object.hasOwn(sourceLabels, source) &&
    typeof context === 'string' && (status === null || typeof status === 'number') && typeof message === 'string';
}

function localTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN');
}

async function load(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const data = await workspace.api('/api/diagnostics');
    if (!Array.isArray(data) || !data.every(isEntry)) throw new Error('诊断日志格式无效');
    entries.value = data;
    if (!verifiedCount.value) history.value = false;
  } catch (cause) {
    error.value = `读取诊断日志失败：${messageOf(cause)}`;
  } finally {
    loading.value = false;
  }
}

function toggle(event: Event): void {
  expanded.value = (event.currentTarget as HTMLDetailsElement).open;
  if (expanded.value) void load();
}
</script>

<template>
  <details class="download-diagnostics" @toggle="toggle">
    <summary>诊断日志</summary>
    <div v-if="expanded" class="surface diagnostic-panel">
      <div class="section-heading diagnostic-tools">
        <div class="segmented" role="group" aria-label="诊断日志级别">
          <button v-for="(label, key) in levelLabels" :key="key" type="button" :class="{ active: level === key }"
            :aria-pressed="level === key" @click="level = key">{{ label }}</button>
        </div>
        <div v-if="verifiedCount" class="segmented" role="group" aria-label="复验状态">
          <button type="button" :aria-pressed="!history" :class="{ active: !history }" @click="history = false">
            待处理（{{ entries.length - verifiedCount }}）
          </button>
          <button type="button" :aria-pressed="history" :class="{ active: history }" @click="history = true">
            已复验（{{ verifiedCount }}）
          </button>
        </div>
        <button type="button" class="button subtle" :disabled="loading" @click="load">
          <Icon name="refresh" />{{ error ? '重试' : '刷新' }}
        </button>
      </div>
      <p v-if="error" class="error-text" role="status">{{ error }}</p>
      <p v-else-if="loading" class="muted" role="status">正在读取诊断日志…</p>
      <p v-else-if="!visibleEntries.length" class="muted" role="status">
        {{ entries.length && level === 'all' ? '暂无待处理日志' : entries.length ? `暂无${levelLabels[level]}日志` : '暂无诊断日志' }}
      </p>
      <ul v-else class="diagnostic-list" tabindex="0" aria-label="诊断日志条目">
        <li v-for="entry in visibleEntries" :key="entry.id">
          <div class="diagnostic-meta">
            <span class="status-badge" :class="entry.level === 'error' ? 'failed' : 'warning'">
              {{ levelLabels[entry.level] }}
            </span>
            <strong>{{ sourceLabels[entry.source] }}</strong>
            <code v-if="entry.context">{{ entry.context }}</code>
            <span v-if="entry.status !== null">HTTP {{ entry.status }}</span>
            <time v-if="entry.createdAt" :datetime="entry.createdAt">{{ localTime(entry.createdAt) }}</time>
          </div>
          <p>{{ entry.message }}</p>
          <details v-if="entry.review" class="diagnostic-review" :open="entry.review.state === 'pending'">
            <summary>{{ entry.review.state === 'verified' ? '复验结果' : '核验进展' }}</summary>
            <div>{{ entry.review.summary }}</div>
            <small>{{ localTime(entry.review.checkedAt) }} · {{ entry.review.evidence }}</small>
          </details>
        </li>
      </ul>
    </div>
  </details>
</template>
