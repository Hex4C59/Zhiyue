<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { json } from '../lib/content';
import { useWorkspace } from '../lib/workspace';

const props = defineProps<{ path: string; text: string; revision: string }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const w = useWorkspace();
const dialog = ref<HTMLDialogElement | null>(null);
const field = ref<HTMLTextAreaElement | null>(null);
const original = props.text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const draft = ref(original);
const dirty = computed(() => draft.value !== original);
const busy = ref(false);
const error = ref('');

onMounted(async () => {
  dialog.value?.showModal();
  await nextTick();
  field.value?.focus();
});

function cancel(): void {
  if (busy.value || (dirty.value && !window.confirm('放弃本次笔记修改？'))) return;
  emit('close');
}

async function save(): Promise<void> {
  if (!dirty.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await w.api('/api/notes/save', json('POST', { path: props.path, revision: props.revision, text: draft.value }));
    emit('saved');
  } catch (cause) {
    error.value = (cause as Error).message || '保存失败，请重试。';
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <Teleport to="body">
  <dialog ref="dialog" class="settings-dialog note-editor" aria-labelledby="note-editor-title" @cancel.prevent="cancel">
    <form class="note-editor-form" @submit.prevent="save" @keydown.ctrl.s.prevent="save" @keydown.meta.s.prevent="save">
      <header class="settings-head"><div>
        <h2 id="note-editor-title">编辑笔记</h2>
        <p :title="path">{{ path.split('/').pop() }}</p>
      </div></header>
      <textarea ref="field" v-model="draft" :readonly="busy" aria-label="笔记正文（Markdown）" spellcheck="false" />
      <p v-if="error" role="alert" class="settings-error">{{ error }}</p>
      <footer>
        <button type="button" class="button subtle" :disabled="busy" @click="cancel">取消</button>
        <button type="submit" class="button primary" :disabled="busy || !dirty" title="Ctrl+S 保存">
          {{ busy ? '保存中…' : '保存' }}
        </button>
      </footer>
    </form>
  </dialog>
  </Teleport>
</template>
