<script setup lang="ts">
import { computed, ref } from 'vue';
import Icon from './Icon.vue';
import type { Paper } from '../lib/types';
import { authorText, json, titleOf } from '../lib/content';
import { paperPublication, publicationVenue, rememberPublication } from '../lib/publication';
import { useWorkspace } from '../lib/workspace';
import { paperDoi, type Publication } from '../../shared/publication.js';

const props = defineProps<{ paper: Paper }>();
const w = useWorkspace();
const expanded = ref(false);
const busy = ref(false);
const error = ref('');
const doi = computed(() => paperDoi(props.paper.doi));
const record = computed(() => paperPublication(props.paper));
const venue = computed(() => publicationVenue(props.paper));
const pages = computed(() => record.value?.pages || props.paper.citationPages);
const volume = computed(() => {
  const info = record.value;
  if (!info?.issue) return info?.volume || '';
  return info.volume ? `${info.volume}(${info.issue})` : `第 ${info.issue} 期`;
});
const citation = computed(() => {
  const info = record.value;
  const authors = info?.authors.join(', ') || authorText(props.paper);
  const details = [venue.value, info?.year || props.paper.year, volume.value, pages.value].filter(Boolean).join(', ');
  return [authors, info?.title || props.paper.title || titleOf(props.paper), details,
    doi.value && `https://doi.org/${doi.value}`].filter(Boolean).join('. ');
});
async function lookup(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const paperId = props.paper.literature_id;
    const url = `/api/papers/${encodeURIComponent(paperId)}/publication`;
    const data = await w.api<Publication>(url, json('POST', {}));
    rememberPublication(data);
    if (w.currentPaper.value?.literature_id === paperId) w.toast('出版信息已更新');
  } catch (cause) { error.value = (cause as Error).message; }
  finally { busy.value = false; }
}
async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(citation.value);
    w.toast('已复制引文');
  } catch {
    expanded.value = true;
    w.toast('请选择引文文本后复制。', true);
  }
}
</script>
<template>
  <section class="paper-publication" aria-label="出版信息与引用">
    <div class="publication-strip">
      <div class="publication-venue" :class="{ muted: !venue }" :title="venue">
        <Icon name="book" /><span>{{ venue || '期刊或会议待补充' }}</span>
      </div>
      <div class="publication-actions">
        <button
          v-if="doi" type="button" class="button" :class="record || venue ? 'subtle' : 'publication-lookup'"
          title="按 DOI 从 Crossref 查询出版信息" :aria-disabled="busy" @click="lookup"
        >
          <Icon name="refresh" />{{ busy ? '查询中…' : record || venue ? '刷新信息' : '补充信息' }}
        </button>
        <button type="button" class="button subtle" @click="copy">复制引文</button>
        <button
          type="button" class="button publication-toggle" aria-label="出版详情"
          :aria-expanded="expanded" aria-controls="publication-details" @click="expanded = !expanded"
        >
          详情<Icon name="chevron" />
        </button>
      </div>
    </div>
    <p v-if="error" class="publication-error error-text" role="status">{{ error }}</p>
    <div v-show="expanded" id="publication-details" class="publication-details">
      <p class="publication-citation">{{ citation }}</p>
      <dl v-if="doi || record || pages" class="publication-facts">
        <div v-if="doi"><dt>DOI</dt><dd><code>{{ doi }}</code></dd></div>
        <div v-if="volume"><dt>卷期</dt><dd>{{ volume }}</dd></div>
        <div v-if="pages"><dt>页码</dt><dd>{{ pages }}</dd></div>
        <template v-if="record">
          <div><dt>被引</dt><dd>{{ record.citedBy ?? '未知' }}</dd></div>
          <div><dt>参考文献</dt><dd>{{ record.references ?? '未知' }}</dd></div>
          <div><dt>Crossref 查询日期</dt><dd>{{ record.checkedAt.slice(0, 10) }}</dd></div>
        </template>
      </dl>
      <p v-if="!record && paper.publicationNote" class="publication-note muted">{{ paper.publicationNote }}</p>
      <p v-if="!doi" class="publication-note muted">缺少 DOI。补充来源记录后可联网查询。</p>
    </div>
  </section>
</template>
