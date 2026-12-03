import { seed } from './helpers/sqliteFixture.js';
import { libraryDbSync } from '../src/lib/libraryDb.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Library } from '../src/lib/library.js';
import { resolvePython, runCli } from '../src/lib/python.js';

// 索引记录只声明测试实际用到的字段；未列出的字段由服务端原样透传。
interface FixtureRecord {
  literature_id: string;
  title?: string;
  authors?: string | string[];
  file: string;
  source_record?: string;
  versions?: unknown[];
}

interface Fixture {
  root: string;
  put: (name: string, text?: string) => Promise<string>;
  records: FixtureRecord[];
  file: string;
  source: string;
  library: Library;
}

async function fixture(t: test.TestContext): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'literature-library-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (name: string, text = ''): Promise<string> => {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    return file;
  };
  const file = 'papers/08_SER/01_资源/paper.pdf';
  const source = 'papers/08_SER/01_资源/paper.来源.json';
  const records: FixtureRecord[] = [
    { literature_id: 'L001', title: 'Paper', authors: 'Alice; Bob', file, source_record: source, versions: [] },
  ];
  seed(root, 'catalog', { records });
  await put(file, '%PDF-test');
  await put(source, JSON.stringify({ display_title_zh: '中文题名', 用户阅读状态: '已读' }));
  await put('notes/子目录/L001_笔记.md', '# Note');
  await put('notes/assets/image.png');
  await put('synthesis/review.md');
  await put('outputs/正常/image.jpg');
  await put('outputs/RECOLA_申请资料/secret.png', 'private');
  const library = new Library({ root, stateDir: path.join(root, '.zhiyue/data') });
  return { root, put, records, file, source, library };
}

test('catalog enrichment and user-only reading persistence; refresh sees catalog updates', async t => {
  const { root, put, records, library, source } = await fixture(t);
  const before = await readFile(path.join(root, source), 'utf8');
  const data = await library.getLibrary();
  assert.equal(data.stats.total, 1);
  const paper = data.papers[0];
  assert.equal(paper.readStatus, 'unread'); assert.equal(paper.starred, false);
  assert.deepEqual(paper.authors, ['Alice', 'Bob']); assert.equal(paper.titleZh, '中文题名');
  assert.equal(paper.category, '08_SER'); assert.equal(paper.subcategory, '01_资源');
  assert.equal(paper.notes[0].path, 'notes/子目录/L001_笔记.md');
  assert.equal(data.categories[0].children[0].count, 1);
  await Promise.all([library.updatePaper('L001', { readStatus: 'reading' }), library.updatePaper('L001', { starred: true })]);
  assert.equal((await library.getPaper('L001'))?.readStatus, 'reading');
  assert.equal((await library.getPaper('L001'))?.starred, true);
  assert.equal(await readFile(path.join(root, source), 'utf8'), before);
  assert.equal(new Library({ root, stateDir: path.join(root, '.zhiyue/data') }).root, root);
  await assert.rejects(library.updatePaper('L001', { readStatus: 'done' }));
  await assert.rejects(library.updatePaper('L002', { starred: true }));
  records.push({ literature_id: 'L002', file: 'papers/08_SER/second.pdf', authors: [] });
  seed(library.root, 'catalog', { records });
  assert.equal((await library.getLibrary()).stats.total, 2);
  await library.refresh(); assert.equal((await library.getLibrary()).stats.total, 2);
});

test('旧索引能显示来源会议，手动补充经冷启动和索引重建仍可读取', async t => {
  const { root, library, file, source, put, records } = await fixture(t);
  const doi = '10.18653/v1/2024.findings-acl.931';
  await put('README.md', `| L001 | 2024 | Ma | [emotion2vec](<${file}>) |`);
  await put(source, JSON.stringify({ literature_id: 'L001', doi, pdf_pages: 14,
    publication_metadata: { venue: 'Findings of ACL 2024', pages: '15747–15760' } }));
  seed(root, 'catalog', { records: [{ ...records[0], doi, venue: '待核实' }] });
  const before = await library.getPaper('L001');
  assert.equal(before?.venue, 'Findings of ACL 2024');
  assert.equal(before?.citationPages, '15747–15760');
  const publication = { doi, title: 'emotion2vec', venue: 'Updated venue', authors: ['Ma'], year: '2024',
    pages: '15747–15760', volume: '', issue: '', checkedAt: '2026-11-28T12:00:00Z', citedBy: 0, references: 12 };
  const loadCold = () => new Library({ root, stateDir: library.stateDir }).getPaper('L001');
  libraryDbSync(root, 'publication.save', { id: 'L001', source, publication });
  assert.deepEqual(JSON.parse(await readFile(path.join(root, source), 'utf8')).Crossref出版信息, publication);
  assert.deepEqual((await loadCold())?.publication, publication);
  await runCli({ root, python: resolvePython(), args: ['catalog'] });
  const rebuilt = await loadCold();
  assert.deepEqual(rebuilt?.publication, publication);
  assert.equal(rebuilt?.pages, 14);
  assert.equal(rebuilt?.citationPages, '15747–15760');
});

test('无 DOI 的旧会议论文可从 OpenAlex 候选只补上期刊或会议', async t => {
  const { root, put, records, source, library } = await fixture(t);
  await put('README.md', `| L001 | 2014 | Meyer | [Paper](<papers/08_SER/01_资源/paper.pdf>) |`);
  // 来源记录只有题名，没有 DOI，与 L662 的情况一致。
  await put(source, JSON.stringify({ 文献编号: 'L001', 题名: 'Paper', 作者: 'Meyer' }));
  seed(root, 'catalog', { records: [{ ...records[0], doi: '', venue: '待核实' }] });
  const snapshot = {
    doi: '', title: 'Paper', venue: 'ITG Symposium of Speech Communication', authors: ['Meyer'], year: '2014',
    volume: '', issue: '', pages: '', citedBy: null, references: null,
    checkedAt: '2026-12-02T00:00:00Z', source: 'openalex' as const,
  };
  libraryDbSync(root, 'publication.save', {
    id: 'L001', source, publication: snapshot, adoptVenue: snapshot.venue,
  });
  const record = JSON.parse(await readFile(path.join(root, source), 'utf8'));
  assert.equal(record['期刊或会议'], snapshot.venue);
  assert.equal(record.DOI, undefined, '无 DOI 时不得伪造 DOI 字段');
  assert.deepEqual(record['Crossref出版信息'], snapshot);
  await runCli({ root, python: resolvePython(), args: ['catalog'] });
  const rebuilt = await new Library({ root, stateDir: library.stateDir }).getPaper('L001');
  assert.equal(rebuilt?.venue, snapshot.venue);
  assert.equal(rebuilt?.doi, '');
});

test('来源记录已有 DOI 时只能用 DOI 写入，不能用期刊会议绕过核对', async t => {
  const { root, records, source, library } = await fixture(t);
  const doi = '10.1109/icassp.2014.6854658';
  seed(root, 'catalog', { records: [{ ...records[0], doi, venue: '待核实' }] });
  assert.throws(() => libraryDbSync(root, 'publication.save', {
    id: 'L001', source,
    publication: { doi: '', title: 'Paper', venue: 'Fake venue', authors: [], year: '2014', volume: '', issue: '',
      pages: '', citedBy: null, references: null, checkedAt: '2026-12-02T00:00:00Z' },
    adoptVenue: 'Fake venue',
  }), /含 DOI/);
  assert.equal((await library.getPaper('L001'))?.venue, '待核实');
});

test('翻译按主键查当前库原文，状态写入与索引重建相互独立', async t => {
  const a = await fixture(t), b = await fixture(t);
  t.mock.method(a.library, '_data', () => assert.fail('翻译不应加载全库索引'));
  t.mock.method(a.library, '_reading', () => assert.fail('翻译不应加载阅读状态'));
  const file = await a.library.primaryPdf('L001');
  assert.notEqual(file, await b.library.primaryPdf('L001'));
  libraryDbSync(a.root, 'state.patch', { id: 'L001', fields: { starred: true } });
  assert.equal(await a.library.primaryPdf('L001'), file);
  const moved = 'papers/moved.pdf';
  await a.put(moved, '%PDF-moved');
  seed(a.root, 'catalog', { records: [{ ...a.records[0], file: moved }] });
  assert.equal(await a.library.primaryPdf('L001'), await realpath(path.join(a.root, moved)));
  const alias = 'papers/alias';
  await symlink(path.join(a.root, 'papers'), path.join(a.root, alias), 'junction');
  seed(a.root, 'catalog', { records: [{ ...a.records[0], file: `${alias}/moved.pdf` }] });
  await assert.rejects(a.library.primaryPdf('L001'), /符号链接/);
});

test('跨目录版本及来源记录在各自文件夹可见，同一篇在父目录只计一次', async t => {
  const { library, put, records, file } = await fixture(t);
  records[0]!.versions = [{ file }, {
    file: 'papers/08_SER/02_正式版/paper.pdf', source_record: 'papers/08_SER/02_正式版/paper.来源.json',
    versions: [{ source_record: 'papers/09_来源/paper.来源.json' }],
  }];
  seed(library.root, 'catalog', { records });
  const { stats, papers, categories } = await library.getLibrary();
  assert.equal(stats.total, 1);
  assert.equal(papers[0]?.file, file);
  assert.deepEqual(papers[0]?.relatedFolders, ['08_SER/02_正式版', '09_来源']);
  assert.deepEqual(categories.map(c => [c.id, c.count]), [['08_SER', 1], ['09_来源', 1]]);
  assert.deepEqual(categories[0]?.children.map(c => [c.name, c.count]), [['01_资源', 1], ['02_正式版', 1]]);
});

test('按编号查询只复制单篇，返回值隔离且刷新同步编号索引', async t => {
  const { library, put, records } = await fixture(t);
  const expected = (await library.getLibrary()).papers[0];
  const clone = globalThis.structuredClone;
  const inputs: unknown[] = [];
  globalThis.structuredClone = (value, options) => { inputs.push(value); return clone(value, options); };
  try {
    const paper = await library.getPaper('L001');
    assert.deepEqual(paper, expected);
    assert.equal(inputs.length, 1);
    assert.equal((inputs[0] as { id: string }).id, 'L001');
    assert.equal('papers' in (inputs[0] as object), false);
    paper!.authors[0] = '外部修改';
    paper!.notes[0]!.path = '外部路径';
    assert.deepEqual(await library.getPaper('L001'), expected);
    assert.equal(await library.getPaper('missing'), null);
    records.push({ literature_id: 'L002', title: '新文献', file: 'papers/08_SER/new.pdf' });
    seed(library.root, 'catalog', { records });
    assert.equal((await library.getPaper('L002'))?.title, '新文献');
    await library.refresh();
    assert.equal((await library.getPaper('L002'))?.title, '新文献');
  } finally { globalThis.structuredClone = clone; }
});

test('单篇查询看到外部阅读状态修改，更新仅读取一次并返回提交后的单篇', async t => {
  const { library, put } = await fixture(t);
  assert.equal((await library.getPaper('L001'))?.readStatus, 'unread');
  libraryDbSync(library.root, 'state.patch', { id: 'L001', fields: { readStatus: 'reading', starred: true } });
  assert.equal((await library.getPaper('L001'))?.readStatus, 'reading');
  assert.equal((await library.getPaper('L001'))?.starred, true);
  libraryDbSync(library.root, 'state.patch', { id: 'L001', fields: { readStatus: 'read', starred: false } });
  assert.equal((await library.getPaper('L001'))?.readStatus, 'read');
  const read = library._reading.bind(library);
  let reads = 0;
  library._reading = () => { reads++; return read(); };
  const updated = await library.updatePaper('L001', { starred: true });
  assert.equal(reads, 0);
  assert.equal(updated?.readStatus, 'read');
  assert.equal(updated?.starred, true);
  assert.equal(updated?.notes.length, 1);
});

test('提交前未完成的只读状态不能覆盖后续串行更新', async t => {
  const { library, put } = await fixture(t);
  libraryDbSync(library.root, 'state.patch', { id: 'L001', fields: { readStatus: 'unread', starred: false } });
  const before = await library._reading();
  const external = new Library({ root: library.root, stateDir: library.stateDir });
  await Promise.all([external.updatePaper('L001', { readStatus: 'read' }), library.updatePaper('L001', { starred: true })]);
  assert.equal(before.L001?.starred, false);
  assert.deepEqual((await library._reading()).L001, { readStatus: 'read', starred: true });
});

test('empty folders appear as categories and new folders continue numbering', async t => {
  const { root, library } = await fixture(t);
  await mkdir(path.join(root, 'papers/09_空分类'), { recursive: true });
  let data = await library.getLibrary();
  const empty = data.categories.find(c => c.id === '09_空分类');
  assert.ok(empty);
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.children, []);
  assert.deepEqual(data.categories.map(c => c.id), ['08_SER', '09_空分类']);

  const created = await library.createCategory('临床_应用');
  assert.equal(created.category, '10_临床_应用');
  assert.equal(await readFile(path.join(root, 'papers/10_临床_应用/.keep')).catch((e: NodeJS.ErrnoException) => e.code), 'ENOENT');
  data = await library.getLibrary();
  assert.equal(data.categories.find(c => c.id === '10_临床_应用')?.count, 0);

  const child = await library.createCategory('实验数据', created.category);
  assert.deepEqual(child, { category: created.category, subcategory: '01_实验数据' });
  assert.ok((await stat(path.join(root, 'papers', created.category, '01_实验数据'))).isDirectory());
  await assert.rejects(library.createCategory('实验数据', created.category), /同名文件夹已存在/);
  await assert.rejects(library.createCategory('子类', '不存在'), /父文件夹不存在/);
  await assert.rejects(library.createCategory('子类', `${created.category}/01_实验数据`), /父文件夹无效/);
  await assert.rejects(library.createCategory('临床_应用'), /同名文件夹已存在/);
  await assert.rejects(library.createCategory('08_临床_应用'), /同名文件夹已存在/);
  await assert.rejects(library.createCategory('../逃逸'), /不允许的字符/);
  await assert.rejects(library.createCategory('CON'), /不能用作文件夹/);
  await assert.rejects(library.createCategory('   '), /请输入文件夹名称/);
  await assert.rejects(library.createCategory(123), /文件夹名称无效/);
});

test('deleteCategory 只接受有效路径并委托 Python 移入回收站', async t => {
  const { library } = await fixture(t);
  const calls: string[][] = [];
  library.categoryCommand = async (args) => {
    calls.push(args);
    return { category: '09_空目录', subcategory: '', trashed: '.zhiyue/trash/categories/x_09_空目录' };
  };
  assert.deepEqual(await library.deleteCategory('09_空目录', ''), {
    category: '09_空目录', subcategory: '', trashed: '.zhiyue/trash/categories/x_09_空目录',
  });
  assert.deepEqual(calls[0], ['delete-category', '--category', '09_空目录']);
  await library.deleteCategory('09_空目录', '01_子目录');
  assert.deepEqual(calls[1], ['delete-category', '--category', '09_空目录', '--subcategory', '01_子目录']);
  await assert.rejects(library.deleteCategory('../逃逸', ''), /文件夹路径无效/);
  await assert.rejects(library.deleteCategory('09_空目录', '../逃逸'), /文件夹路径无效/);
});

test('resolveCategory 接受显示名或编号目录，movePaper 委托 Python 执行', async t => {
  const { root, library } = await fixture(t);
  await mkdir(path.join(root, 'papers/08_SER/02_预算'), { recursive: true });
  assert.deepEqual(await library.resolveCategory('ser'), { category: '08_SER', subcategory: '', path: 'papers/08_SER' });
  assert.deepEqual(await library.resolveCategory('papers/08_SER/资源'),
    { category: '08_SER', subcategory: '01_资源', path: 'papers/08_SER/01_资源' });
  assert.deepEqual(await library.resolveCategory('08_SER/02_预算'),
    { category: '08_SER', subcategory: '02_预算', path: 'papers/08_SER/02_预算' });
  await assert.rejects(library.resolveCategory('不存在'), /没有找到分类/);
  await assert.rejects(library.resolveCategory('08_SER/不存在'), /没有找到子文件夹/);
  await assert.rejects(library.resolveCategory('../逃逸'), /分类目录无效/);
  const calls: string[][] = [];
  library.categoryCommand = async (args) => {
    calls.push(args);
    return { literature_id: 'L001', moved: [] };
  };
  assert.deepEqual(await library.movePaper('l001', '08_SER/资源'), { literature_id: 'L001', moved: [] });
  assert.deepEqual(calls[0], ['move-paper', '--literature-id', 'L001', '--category', 'papers/08_SER/01_资源']);
  await library.movePaper('L001', 'papers/08_SER/01_资源', true);
  assert.deepEqual(calls[1], [...calls[0]!, '--include-related-versions']);
  await assert.rejects(library.movePaper('L001', '08_SER', 'false'), /布尔值/);
  await assert.rejects(library.movePaper('paper', '08_SER'), /L 编号/);
  await assert.rejects(library.movePaper('L001', '不存在'), /没有找到分类/);
});

test('import categories are created with numbering before the batch starts', async t => {
  const { root, library, put } = await fixture(t);
  assert.equal(await library.ensureCategory('papers/实验数据复核/网站导入'), 'papers/09_实验数据复核/网站导入');
  assert.ok((await stat(path.join(root, 'papers/09_实验数据复核/网站导入'))).isDirectory());
  assert.equal(await library.ensureCategory('papers/08_SER/网站导入'), 'papers/08_SER/网站导入');
  assert.equal(await library.ensureCategory('papers/08_SER/01_资源'), 'papers/08_SER/01_资源');
  await assert.rejects(library.ensureCategory('papers/../逃逸'), /文件夹路径无效/);
  await put('papers/08_SER/占位文件', 'x');
  await assert.rejects(library.ensureCategory('papers/08_SER/占位文件'), /不是普通目录/);
});

test('category rename validates input and delegates to the archive CLI', async t => {
  const { library } = await fixture(t);
  const calls: string[][] = [];
  library.categoryCommand = async args => {
    calls.push(args);
    if (args.includes('不存在')) throw Object.assign(new Error('文件夹不存在。'), { statusCode: 404 });
    if (args.includes('--subcategory')) return { category: '08_SER', subcategory: '01_资源整理' };
    return { category: '08_语音识别', subcategory: '' };
  };
  assert.deepEqual(await library.renameCategory('08_SER', '', '语音识别'), {
    category: '08_语音识别',
    subcategory: '',
  });
  assert.deepEqual(calls[0], ['rename-category', '--category', '08_SER', '--name', '语音识别']);
  assert.deepEqual(await library.renameCategory('08_SER', '01_资源', '资源整理'), {
    category: '08_SER',
    subcategory: '01_资源整理',
  });
  assert.deepEqual(calls[1], ['rename-category', '--category', '08_SER', '--name', '资源整理', '--subcategory', '01_资源']);
  await assert.rejects(library.renameCategory('../x', '', 'a'), /文件夹路径无效/);
  await assert.rejects(library.renameCategory('08_SER', '..', 'a'), /文件夹路径无效/);
  await assert.rejects(library.renameCategory('不存在', '', 'a'), /文件夹不存在/);
});

test('file allowlist denies traversal, unindexed PDFs, private outputs and active content', async t => {
  const { library, root, file, source, put } = await fixture(t);
  for (const rel of [file, source, 'notes/子目录/L001_笔记.md', 'notes/assets/image.png', 'synthesis/review.md', 'outputs/正常/image.jpg']) {
    assert.equal(await library.safeFile(rel), await realpath(path.join(root, rel)));
  }
  await put('papers/08_SER/unindexed.pdf'); await put('notes/script.svg'); await put('notes/index.html'); await put('notes/private.json');
  for (const rel of ['../README.md', '/etc/passwd', 'C:/Windows/win.ini', 'notes/../tools/key.json', 'notes/%2e%2e/key.txt', 'notes\\assets\\image.png', 'papers/08_SER/unindexed.pdf', 'notes/script.svg', 'notes/index.html', 'notes/private.json', 'outputs/RECOLA_申请资料/secret.png', 'docs/内部/info.txt', '.git/config', 'tools/credentials.json', 'notes/.git/config', 'outputs/正常/readme.txt']) {
    await assert.rejects(library.safeFile(rel), () => true, rel);
  }
});

test('readDocument 只读 README、笔记、综述和成果，并按偏移截断', async t => {
  const { library, put } = await fixture(t);
  await put('README.md', '# 总索引\n第一行');
  await put('outputs/报告.md', '## 成果\n结论');
  const readme = await library.readDocument('README.md', 0, 5);
  assert.equal(readme.text, '# 总索引');
  assert.equal(readme.offset, 0);
  assert.equal(readme.totalChars, 9);
  assert.equal(readme.truncated, true);
  assert.equal((await library.readDocument('notes/子目录/L001_笔记.md')).text, '# Note');
  assert.match((await library.readDocument('outputs/报告.md')).text, /结论/);
  assert.equal((await library.readDocument('notes/子目录/L001_笔记.md', 2, 2)).text, 'No');
  await assert.rejects(library.readDocument('papers/08_SER/01_资源/paper.pdf'), /只允许/);
  await assert.rejects(library.readDocument('notes/assets/image.png'), /Markdown/);
  await assert.rejects(library.readDocument('notes/子目录/L001_笔记.md', -1), /偏移/);
  await assert.rejects(library.readDocument('notes/子目录/L001_笔记.md', 0, 120001), /偏移/);
  await assert.rejects(library.readDocument('synthesis/missing.md'), /不存在/);
});

test('symlink file alias cannot expose an unindexed target', async t => {
  const { library, root, put } = await fixture(t);
  const target = await put('tools/private.txt', 'secret');
  try { await symlink(target, path.join(root, 'notes/leak.txt')); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code && ['EPERM', 'EACCES'].includes(code)) return t.skip('当前Windows账户无文件symlink权限');
    throw e;
  }
  await assert.rejects(library.safeFile('notes/leak.txt'));
});

// 删除笔记只做移动，回收站路径带时间戳，索引与统计随之刷新。
test('删除笔记移入回收站并刷新索引', async t => {
  const { root, library } = await fixture(t);
  const before = await library.getPaper('L001');
  assert.equal(before?.notes.length, 1);
  const result = await library.deleteNote('notes/子目录/L001_笔记.md');
  assert.match(result.trashed, /^\.zhiyue\/trash\/notes\/.+L001_笔记\.md$/);
  const trashed = path.join(root, ...result.trashed.split('/'));
  assert.equal(await readFile(trashed, 'utf8'), '# Note');
  await assert.rejects(readFile(path.join(root, 'notes/子目录/L001_笔记.md')), /ENOENT/);
  assert.deepEqual(result.library.papers[0]?.notes, []);
  assert.equal(result.library.stats.withNotes, 0);

  for (const rel of [
    'notes/../../README.md',
    'papers/08_SER/01_资源/paper.pdf',
    'synthesis/review.md',
    'notes/assets/image.png',
    'notes/missing.md',
  ]) {
    await assert.rejects(library.deleteNote(rel), () => true, rel);
  }
});
