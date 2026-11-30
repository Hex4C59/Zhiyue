import assert from 'node:assert/strict';
import test from 'node:test';
import { localSearchPage, searchLocalPapers, tokenize } from '../src/lib/localSearch.js';
import type { LibraryPaper } from '../src/lib/library.js';

const paper = (over: Partial<LibraryPaper> & { literature_id: string }): LibraryPaper => ({
  id: over.literature_id, file: `papers/${over.literature_id}.pdf`, authors: [], titleZh: '', category: 'C',
  subcategory: '', notes: [], ...over,
} as LibraryPaper);

const samples: LibraryPaper[] = [
  paper({ literature_id: 'L028', year: 2024, doi: '10.18653/v1/2024.findings-acl.931',
    title: 'emotion2vec: Self-Supervised Pre-Training for Speech Emotion Representation',
    titleZh: 'emotion2vec：自监督预训练语音情感表征', authors: ['Ziyang Ma', 'Xie Chen'],
    venue: 'Findings of ACL 2024', abstract: 'We learn speech representations without labels.' }),
  paper({ literature_id: 'L041', year: 2023, title: 'Speech emotion recognition with wav2vec',
    titleZh: '基于 wav2vec 的语音情感识别', authors: ['Ann Lee'], venue: 'ICASSP 2023' }),
  paper({ literature_id: 'L200', year: 2025, title: 'Speech enhancement for hearing aids',
    authors: ['Bo Ma'], venue: 'Interspeech 2025' }),
  paper({ literature_id: 'L300', year: 2022, title: 'Emotion classification in text',
    authors: ['Cy Ng'], venue: 'EMNLP 2022' }),
];

test('多词 AND：只含其中一词的论文不入选', () => {
  const hits = searchLocalPapers(samples, 'speech emotion');
  assert.deepEqual(hits.map(h => h.paper.literature_id), ['L028', 'L041']);
});

test('中文长词按同义词表拆开后命中英文题名，并排在首位', () => {
  assert.ok(tokenize('自监督 语音 情感').length === 3);
  const page = localSearchPage(samples, '自监督语音情感识别');
  assert.equal(page.hits[0]?.paper.literature_id, 'L028');
  assert.ok(page.total >= 1);
});

test('编号与 DOI 的权重高于题名', () => {
  const byId = localSearchPage(samples, 'L028');
  assert.equal(byId.hits[0]?.paper.literature_id, 'L028');
  assert.ok((byId.hits[0]?.score ?? 0) >= 100);
  const byDoi = localSearchPage(samples, '10.18653/v1/2024.findings-acl.931');
  assert.equal(byDoi.hits[0]?.paper.literature_id, 'L028');
});

test('引号短语只匹配连续文本', () => {
  const phrase = searchLocalPapers(samples, '"speech emotion"');
  assert.deepEqual(phrase.map(h => h.paper.literature_id), ['L028', 'L041']);
  // L028 用的是 "Speech Emotion" 连续短语；L200 的 "Speech enhancement" 不应命中。
  assert.equal(phrase.some(h => h.paper.literature_id === 'L200'), false);
  const two = searchLocalPapers(samples, 'speech representations');
  assert.deepEqual(two.map(h => h.paper.literature_id), ['L028'], '多词不必连续');
});

test('排序稳定：同分按年份降序、编号升序，重复调用一致', () => {
  const tied = [
    paper({ literature_id: 'L010', year: 2022, title: 'Same topic alpha' }),
    paper({ literature_id: 'L009', year: 2024, title: 'Same topic beta' }),
    paper({ literature_id: 'L012', year: 2024, title: 'Same topic gamma' }),
  ];
  const first = searchLocalPapers(tied, 'same topic').map(h => h.paper.literature_id);
  assert.deepEqual(first, ['L009', 'L012', 'L010']);
  assert.deepEqual(searchLocalPapers(tied, 'same topic').map(h => h.paper.literature_id), first);
});

test('分页给出 total、returned 与 nextOffset', () => {
  const many = Array.from({ length: 25 }, (_, i) =>
    paper({ literature_id: `L${String(i + 1).padStart(3, '0')}`, year: 2020 + (i % 5), title: `Survey of topic ${i}` }));
  const first = localSearchPage(many, 'survey of topic', 10, 0);
  assert.deepEqual([first.total, first.returned, first.nextOffset], [25, 10, 10]);
  const last = localSearchPage(many, 'survey of topic', 10, 20);
  assert.deepEqual([last.returned, last.nextOffset], [5, null]);
});

test('两词只中一个时不回落，三词中两个才回落', () => {
  const strictMiss = localSearchPage(samples, 'speech nonexistentword');
  assert.deepEqual([strictMiss.total, strictMiss.partial], [0, false]);
  const relaxed = localSearchPage(samples, 'speech emotion nonexistentword');
  assert.equal(relaxed.partial, true, '三词中两词命中时按多数词回落');
  assert.ok(relaxed.total >= 1);
});

test('边界参数与空查询抛中文错误', () => {
  assert.throws(() => localSearchPage(samples, '   '), /不能为空/);
  assert.throws(() => localSearchPage(samples, 'x'.repeat(201)), /200/);
  assert.throws(() => localSearchPage(samples, 'speech', 0), /1至50/);
  assert.throws(() => localSearchPage(samples, 'speech', 51), /1至50/);
  assert.throws(() => localSearchPage(samples, 'speech', 20, 2001), /0至2000/);
  assert.throws(() => localSearchPage(samples, 'a b c d e f g h i j k l m'), /12/);
});
