import assert from 'node:assert/strict';
import test from 'node:test';
import { lookupPublication, searchPublication } from '../src/lib/publication.js';

const doi = '10.1234/example';
test('按 DOI 读取会议论文的正式题名、团体作者和计数，保留零值', async () => {
  const publication = await lookupPublication(doi, async (url) => {
    assert.equal(url, `https://api.crossref.org/works/${encodeURIComponent(doi)}`);
    return Response.json({ message: { DOI: doi.toUpperCase(), title: ['Published title'],
      event: { name: 'Conference' }, author: [{ name: 'Group' }], issued: { 'date-parts': [[2024]] },
      'is-referenced-by-count': 0, 'reference-count': 12 } });
  });
  assert.equal(publication.venue, 'Conference');
  assert.deepEqual(publication.authors, ['Group']);
  assert.equal(publication.citedBy, 0);
  assert.equal(publication.references, 12);
});

test('查询缺少 DOI 或服务返回其他论文时报告原因', async () => {
  await assert.rejects(lookupPublication('待核实'), /补充 DOI/);
  await assert.rejects(lookupPublication(doi, async () => Response.json({ message: { DOI: '10.1234/other' } })), /不符/);
});

test('来源缺 DOI 时按题名与作者筛选 Crossref 候选，忽略不相干的记录', async () => {
  const hits: string[] = [];
  const candidates = await searchPublication({
    title: 'A New Evaluation Methodology for Speech Emotion Recognition With Confidence Output',
    authors: ['P. Meyer', 'T. Fingscheidt'], year: '2014',
  }, async (url) => {
    hits.push(String(url));
    return Response.json({ message: { items: [
      { DOI: '10.1109/ICASSP.2014.6854658',
        title: ['A New Evaluation Methodology for Speech Emotion Recognition With Confidence Output'],
        'container-title': ['2014 IEEE International Conference on Acoustics, Speech and Signal Processing'],
        author: [{ given: 'P.', family: 'Meyer' }, { given: 'T.', family: 'Fingscheidt' }],
        issued: { 'date-parts': [[2014]] } },
      { DOI: '10.1109/OTHER.2014.1', title: ['A compact formulation of turbo audio-visual speech recognition'] },
      { DOI: '', title: ['A New Evaluation Methodology for Speech Emotion Recognition With Confidence Output'] },
    ] } });
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.doi, '10.1109/icassp.2014.6854658');
  assert.equal(candidates[0]?.year, '2014');
  assert.match(candidates[0]?.venue ?? '', /ICASSP|Acoustics/);
  assert.match(hits[0] ?? '', /query\.bibliographic=/);
  assert.match(hits[0] ?? '', /query\.author/);
  assert.match(hits[0] ?? '', /filter=from-pub-date%3A2014/);
});

test('题名过短时不发起按题名查询', async () => {
  await assert.rejects(searchPublication({ title: '短' }, async () => assert.fail('不应请求')), /过短/);
});
