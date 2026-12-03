<script setup lang="ts">
import { computed, inject, nextTick, reactive, ref } from 'vue';
import { categoryChoices } from '../lib/content';
import { activeJob, statusLabels } from '../lib/workspace';
import { isFailedDownload } from '../lib/workspaceLibrary';
import ConfirmDialog from './ConfirmDialog.vue';
import DiagnosticsLog from './DiagnosticsLog.vue';
import Icon from './Icon.vue';
import PaperMoveDetails from './PaperMoveDetails.vue';
import type { WorkspaceApi } from '../lib/workspace';
import type { BatchHistoryChange, BatchRecord, DownloadRemoval, JobRecord } from '../lib/types';

const workspace = inject('workspace') as WorkspaceApi;
const state = workspace.state;
const defaultCategory = 'papers/09_情感综述调研/网站导入';
const form = reactive({
  title: '',
  input: '',
  category: defaultCategory,
  channel: 'public',
  autoArchive: false,
});
const submitting = ref(false);
const pendingActions = reactive(new Set<string>());
const categories = computed(() => categoryChoices(state.categories, defaultCategory));
// 与后端 entriesFrom 的口径一致：JSON 数组或 entries/条目 计条目数，其余按非空行计数；
// 未写完的 JSON 不计数，避免输入过程中闪烁误导。
const entryCount = computed<number>(() => {
  const text = form.input.trim();
  if (!text) return 0;
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) return parsed.length;
      if (parsed && typeof parsed === 'object') {
        const record = parsed as { entries?: unknown; 条目?: unknown; doi?: unknown; title?: unknown };
        const rows = record.entries ?? record.条目;
        if (Array.isArray(rows)) return rows.length;
        return record.doi || record.title ? 1 : 0;
      }
      return 0;
    } catch { return 0; }
  }
  return text.split(/\r?\n/).filter((line) => line.trim()).length;
});
const flowSteps = ['导入清单', '查重下载', '身份核验', '归档编号'];
const jobs = computed(() => [...state.jobs.values()].reverse());
// 已完成任务保留最近的日志入口。失败任务仍作为待处理项直接显示。
const finished = (job: JobRecord): boolean => job.status === 'completed';
const activeJobs = computed(() => jobs.value.filter((job) => !finished(job)));
const completedJobs = computed(() => jobs.value.filter(finished));
const historyJobs = computed(() => completedJobs.value.slice(0, 20));
const showHistory = ref(false);
const showBatchHistory = ref(false);
const historyBusy = ref(false);
const deleteTarget = ref<DownloadRemoval | null>(null);
const deleting = ref(false);
let deleteTrigger: HTMLButtonElement | null = null;
const deleteMessage = computed(() => {
  const target = deleteTarget.value;
  if (!target) return '';
  if ('batch' in target) return `从下载中心和历史批次中永久移除「${target.batch}」的列表记录。`;
  const job = state.jobs.get(target.jobId);
  return `永久删除「${job?.title || job?.batch || target.jobId}」的任务记录、执行步骤和日志。`;
});
const busyBatches = computed(() => {
  const busy = new Set(pendingActions);
  for (const job of jobs.value) if (job.batch && activeJob(job)) busy.add(job.batch);
  return busy;
});
const inHistory = (batch: BatchRecord) => batch.hidden && !busyBatches.value.has(batch.batch);
const currentBatches = computed(() => state.batches.filter(batch => !inHistory(batch)));
const historyBatches = computed(() => state.batches.filter(inHistory));
const canHideArchived = computed(() => currentBatches.value.some(batch =>
  batch.entries > 0 && batch.counts.archived === batch.entries && !busyBatches.value.has(batch.batch)));
const hasActiveWork = computed(
  () => Boolean(state.downloadsError) || activeJobs.value.length > 0 || currentBatches.value.length > 0,
);
const showResults = computed(() => hasActiveWork.value || (showHistory.value && completedJobs.value.length > 0)
  || (showBatchHistory.value && historyBatches.value.length > 0));
const showHistoryLink = computed(() => !hasActiveWork.value && completedJobs.value.length > 0);
const historyTime = (job: JobRecord): string => {
  const time = new Date(job.updatedAt || job.createdAt || '');
  return Number.isNaN(time.getTime())
    ? ''
    : time.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const resultCounts = (job: JobRecord): unknown => {
  const result = job.result;
  return result && typeof result === 'object' ? (result as { counts?: unknown }).counts : undefined;
};
const counts = (value: unknown): string =>
  Object.entries((value && typeof value === 'object' ? value : {}) as Record<string, unknown>)
    .map(([key, count]) => `${statusLabels[key] || key} ${String(count)}`)
    .join(' · ');
const errorText = (error: unknown): string => (typeof error === 'string' ? error : JSON.stringify(error));
const logText = (log: unknown): string =>
  Array.isArray(log)
    ? log.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n')
    : typeof log === 'string' && log ? log : '暂无日志';
const actions: Array<[string, string]> = [
  ['download', '继续下载'],
  ['verify', '核验文件'],
  ['archive', '归档入库'],
  ['ieee', '提交IEEE获取'],
  ['collect', '收集机构下载'],
];
async function submit(): Promise<void> {
  if (!form.input.trim() || submitting.value) return;
  submitting.value = true;
  try {
    await workspace.createDownload({ ...form, title: form.title.trim(), input: form.input.trim() });
  } finally {
    submitting.value = false;
  }
}
async function act(batch: string, action: string): Promise<void> {
  if (busyBatches.value.has(batch) || historyBusy.value) return;
  pendingActions.add(batch);
  try {
    await workspace.batchAction(batch, action);
  } finally {
    pendingActions.delete(batch);
  }
}
function requestDelete(target: DownloadRemoval, event: MouseEvent): void {
  deleteTrigger = event.currentTarget as HTMLButtonElement;
  deleteTarget.value = target;
}
async function closeDelete(): Promise<void> {
  deleteTarget.value = null;
  await nextTick();
  const fallback = document.getElementById('refresh-downloads') ?? document.getElementById('download-input');
  (deleteTrigger?.isConnected ? deleteTrigger : fallback)?.focus({ preventScroll: true });
  deleteTrigger = null;
}
async function confirmDelete(): Promise<void> {
  if (!deleteTarget.value || deleting.value) return;
  deleting.value = true;
  try {
    await workspace.removeDownloadRecord(deleteTarget.value);
  } finally {
    deleting.value = false;
    await closeDelete();
  }
}
async function changeHistory(change: BatchHistoryChange): Promise<void> {
  if (historyBusy.value) return;
  const trigger = document.activeElement;
  historyBusy.value = true;
  try {
    await workspace.updateBatchHistory(change);
  } finally {
    historyBusy.value = false;
  }
  await nextTick();
  if (trigger && !trigger.isConnected && document.activeElement === document.body) {
    document.querySelector<HTMLButtonElement>('#batch-history-toggle, [data-hide-batch]:not(:disabled)')?.focus();
  }
}
</script>

<template>
  <section id="downloads-view" class="downloads-view" :class="{ idle: !showResults }">
    <div class="download-intro">
      <h2>添加论文</h2>
      <p>
        粘贴 DOI 或题名，自动下载、核验并归档。
        <button v-if="showHistoryLink" type="button" class="text-button history-link"
          @click="showHistory = !showHistory">
          {{ showHistory ? '收起历史任务' : `历史任务（${completedJobs.length}）` }}
        </button>
        <button v-if="historyBatches.length" id="batch-history-toggle" type="button" class="text-button history-link"
          :aria-expanded="showBatchHistory" @click="showBatchHistory = !showBatchHistory">
          {{ showBatchHistory ? '收起历史批次' : `历史批次（${historyBatches.length}）` }}
        </button>
      </p>
      <DiagnosticsLog />
    </div>
    <div class="download-columns">
      <form id="download-form" class="surface download-form" @submit.prevent="submit">
        <div class="surface-heading">
          <span class="form-mark"><Icon name="download" /></span>
          <div class="form-title">
            <h3>新建下载任务</h3>
            <p>支持 DOI、题名与 JSON 清单，每行一项</p>
          </div>
        </div>
        <div class="field">
          <div class="field-head">
            <label for="download-input">论文信息</label>
            <span
              v-if="entryCount"
              class="entry-count"
              :class="{ over: entryCount > 500 }"
              :title="entryCount > 500 ? '单次最多 500 条' : '按非空行或 JSON 条目计数'"
            >{{ entryCount }} 条</span>
          </div>
          <textarea
            id="download-input"
            v-model="form.input"
            rows="6"
            required
            placeholder="10.1109/TASLP.2020.2964956&#10;Speech emotion recognition: a survey&#10;或粘贴 JSON 清单"
          />
        </div>
        <div class="field-row">
          <div class="field">
            <label for="download-category">归档分类</label>
            <select id="download-category" v-model="form.category">
              <option v-for="[value, label] in categories" :key="value" :value="value">{{ label }}</option>
            </select>
          </div>
          <div class="field">
            <label for="download-channel">获取渠道</label>
            <select id="download-channel" v-model="form.channel">
              <option value="public">公开来源</option>
              <option value="auto">自动选择</option>
              <option value="ieee">IEEE / 机构渠道</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="download-title">任务名称 <span class="muted">可选</span></label>
          <input id="download-title" v-model="form.title" placeholder="例如：语音情感识别 · 经典文献" />
        </div>
        <div class="download-footer">
          <label class="check-label"
            ><input id="auto-archive" v-model="form.autoArchive" type="checkbox" />核验后自动归档</label
          >
          <button
            id="start-download"
            type="submit"
            class="button primary"
            :disabled="submitting || !form.input.trim()"
          >
            <Icon name="plus" />创建下载任务
          </button>
        </div>
        <p class="muted form-note">机构认证与需要确认的操作，由后端工具返回状态。</p>
      </form>
      <div v-if="showResults" class="download-results">
        <div class="section-heading">
          <h3>任务与批次</h3>
          <button id="refresh-downloads" class="button subtle" @click="workspace.loadDownloads">
            <Icon name="refresh" />刷新
          </button>
        </div>
        <div id="download-jobs">
          <div v-if="state.downloadsError" class="surface empty">
            <p>{{ state.downloadsError }}</p>
            <button class="button subtle" @click="workspace.loadDownloads">重试</button>
          </div>
          <template v-else>
            <article v-for="job in activeJobs" :key="job.id" class="job-card">
              <div class="job-heading">
                <h4>{{ job.title || job.batch || job.id }}</h4>
                <div class="download-record-tools">
                  <span class="status-badge"
                    :class="{ failed: ['error', 'failed'].includes(job.status), running: activeJob(job) }">
                    {{ statusLabels[job.status] || job.status || '状态待确认' }}
                  </span>
                  <button v-if="isFailedDownload(job)" type="button" class="text-button remove-record"
                    :data-remove-job="job.id" :aria-label="`删除失败任务记录 ${job.title || job.id}`"
                    @click="requestDelete({ jobId: job.id }, $event)">删除记录</button>
                </div>
              </div>
              <p v-if="job.error" class="error-text">{{ errorText(job.error) }}</p>
              <p>{{ job.message || job.action || '' }}</p>
              <p v-if="resultCounts(job)" class="job-counts">
                批次结果：{{ counts(resultCounts(job)) || '暂无计数' }}
              </p>
              <PaperMoveDetails v-if="job.moveResult" :result="job.moveResult" />
              <details :data-job-details="job.id">
                <summary>查看任务日志</summary>
                <pre class="job-log">{{ logText(job.log) }}</pre>
              </details>
            </article>
            <details v-if="completedJobs.length" class="job-history" data-job-history>
              <summary>
                已完成任务 <span class="muted">{{ completedJobs.length }} 条</span>
              </summary>
              <article v-for="job in historyJobs" :key="job.id" class="job-card compact">
                <div class="job-heading">
                  <h4>{{ job.title || job.batch || job.id }}</h4>
                  <span v-if="historyTime(job)" class="job-time">{{ historyTime(job) }}</span>
                  <span class="status-badge">{{ statusLabels[job.status] || job.status }}</span>
                </div>
                <p v-if="job.error" class="error-text">{{ errorText(job.error) }}</p>
                <PaperMoveDetails v-if="job.moveResult" :result="job.moveResult" />
                <details :data-job-details="job.id">
                  <summary>查看任务日志</summary>
                  <pre class="job-log">{{ logText(job.log) }}</pre>
                </details>
              </article>
            </details>
          </template>
        </div>
        <div id="download-batches">
          <div v-if="currentBatches.length" class="section-heading">
            <h3>已有下载批次</h3>
            <button type="button" class="text-button" data-hide-archived :disabled="historyBusy || !canHideArchived"
              title="将所有条目都已归档的空闲批次移入历史" @click="changeHistory({ action: 'hide-archived' })">
              收起已归档批次
            </button>
          </div>
          <article v-for="batch in currentBatches" :key="batch.batch" class="batch-card">
            <div class="job-heading">
              <h4>{{ batch.batch }}</h4>
              <div class="download-record-tools">
                <span class="status-badge">{{ batch.entries }} 条</span>
                <button v-if="batch.canRemove" type="button" class="text-button remove-record"
                  :data-remove-batch="batch.batch" :aria-label="`删除批次记录 ${batch.batch}`"
                  :disabled="historyBusy || busyBatches.has(batch.batch)"
                  @click="requestDelete({ batch: batch.batch }, $event)">删除记录</button>
              </div>
            </div>
            <p>{{ counts(batch.counts) }}</p>
            <div class="batch-actions">
              <button
                v-for="[action, label] in actions"
                :key="action"
                class="button subtle"
                :disabled="historyBusy || busyBatches.has(batch.batch)"
                @click="act(batch.batch, action)"
              >
                {{ label }}
              </button>
              <button type="button" class="text-button batch-history-action" :data-hide-batch="batch.batch"
                :aria-label="`将 ${batch.batch} 移入历史`" :disabled="historyBusy || busyBatches.has(batch.batch)"
                title="收起此批次，之后可从历史批次恢复" @click="changeHistory({ action: 'hide', batch: batch.batch })">
                移入历史
              </button>
            </div>
          </article>
          <template v-if="showBatchHistory && historyBatches.length">
            <div class="section-heading"><h3>历史批次</h3></div>
            <article v-for="batch in historyBatches" :key="batch.batch" class="batch-card">
              <div class="job-heading">
                <h4>{{ batch.batch }}</h4>
                <div class="download-record-tools">
                  <button type="button" class="button subtle" :data-restore-batch="batch.batch" :disabled="historyBusy"
                    :aria-label="`将 ${batch.batch} 恢复到列表`"
                    @click="changeHistory({ action: 'restore', batch: batch.batch })">恢复到列表</button>
                  <button v-if="batch.canRemove" type="button" class="text-button remove-record"
                    :data-remove-batch="batch.batch" :aria-label="`删除批次记录 ${batch.batch}`" :disabled="historyBusy"
                    @click="requestDelete({ batch: batch.batch }, $event)">删除记录</button>
                </div>
              </div>
              <p>{{ counts(batch.counts) || `${batch.entries} 条` }}</p>
            </article>
          </template>
        </div>
      </div>
    </div>
    <ol v-if="!showResults" class="download-steps" aria-label="任务流程">
      <li v-for="(step, index) in flowSteps" :key="step"><i>{{ index + 1 }}</i>{{ step }}</li>
    </ol>
    <ConfirmDialog v-if="deleteTarget" :title="'batch' in deleteTarget ? '删除批次记录？' : '删除失败任务记录？'"
      :message="deleteMessage" confirm-label="删除记录" danger :busy="deleting"
      @cancel="closeDelete" @confirm="confirmDelete" />
  </section>
</template>
