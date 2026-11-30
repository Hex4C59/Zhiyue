<script setup lang="ts">
import { computed } from 'vue';
import { activeTranslationJob, type PdfTranslationJob } from '../../shared/pdfTranslation';
import { titleOf } from '../lib/content';
import { useWorkspace } from '../lib/workspace';

import Icon from './Icon.vue';
const emit = defineEmits<{ requestDelete: [job: PdfTranslationJob, trigger: HTMLButtonElement] }>();
const props = defineProps<{ job: PdfTranslationJob }>();
const w = useWorkspace();
const paper = computed(() => w.paperById.value.get(props.job.paperId));
const title = computed(() => paper.value ? titleOf(paper.value) : '文献已不在当前索引中');
</script>

<template>
  <div class="translation-job" :class="{ failed: job.status === 'failed' }" :data-translation-job="job.id"
    tabindex="0" data-virtual-focus :aria-label="`${job.paperId} ${title}`">
    <div class="translation-job-heading">
      <span class="paper-id">{{ job.paperId }}</span>
      <span class="translation-job-title" :title="title">{{ title }}</span>
      <button v-if="!job.batchId && !activeTranslationJob(job)" type="button" class="icon-button translation-job-delete"
        :aria-label="`删除 ${job.paperId} 的翻译记录`" title="删除单篇翻译记录" :data-translation-job-delete="job.id"
        :disabled="w.state.translationCancelling.has(job.id)"
        @click="emit('requestDelete', job, $event.currentTarget as HTMLButtonElement)"><Icon name="trash" /></button>
    </div>
    <div class="translation-job-stage">
      <span>{{ job.stage }}</span>
      <time v-if="!activeTranslationJob(job)" :datetime="job.updatedAt" :title="job.model">
        {{ new Date(job.updatedAt).toLocaleString('zh-CN') }}
      </time>
      <span v-if="job.status === 'queued'">第 {{ w.queuePositions.value.get(job.id) }} 位</span>
      <span v-else-if="activeTranslationJob(job)">{{ Math.round(job.percent) }}%</span>
    </div>
    <progress
      v-if="job.status !== 'queued' && activeTranslationJob(job)"
      :value="job.percent" max="100" :aria-label="`${job.paperId} 翻译进度`"
    />
    <p v-if="job.error || job.reason" :class="job.error ? 'error-text' : 'muted'">{{ job.error || job.reason }}</p>
  </div>
</template>
