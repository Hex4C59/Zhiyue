import type { LibraryPaper } from './library.js';

/** 检索只做字符串层面的可发现性，不引入分词库或向量检索。 */
const MAX_QUERY = 200;
const MAX_TERMS = 12;
const MAX_LIMIT = 50;
const MAX_OFFSET = 2000;

/**
 * 同义词只做“能找到”，不做语义翻译：未收录的中文词不会自动转英文。
 * 同一组内任意写法都能互相命中，匹配阶段展开，返回结果仍标真实查询词。
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['自监督', '自我监督', 'self-supervised', 'selfsupervised', 'self supervised'],
  ['情感', '情绪', 'emotion', 'emotions', 'affective'],
  ['语音', 'speech', 'voice', 'spoken'],
  ['识别', 'recognition', 'recognize', 'recognise', 'recognition-based'],
  ['表征', '表示', 'representation', 'representations', 'embedding', 'embeddings'],
  ['跨语料库', '跨库', 'cross-corpus', 'cross corpus', 'cross-corpus'],
  ['预训练', 'pretraining', 'pre-training', 'pre-trained', 'pretrained'],
];

export interface LocalSearchHit {
  paper: LibraryPaper;
  score: number;
  matched: string[];
  /** 严格多词未命中，本条按多数词回落得到。 */
  partial: boolean;
}

export interface LocalSearchPage {
  query: string;
  total: number;
  returned: number;
  offset: number;
  nextOffset: number | null;
  /** 严格 AND 无结果时按多数词回落，此时为 true，提醒调用方这是放宽后的命中。 */
  partial: boolean;
  hits: Array<LocalSearchHit>;
}

interface Token {
  /** 用户实际输入的词，用于回报 matched。 */
  raw: string;
  /** 归一化后的匹配用词。 */
  text: string;
  phrase: boolean;
}

const onlyText = (value: string): string => value.normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const CJK = /[\u3400-\u9fff]/u;
const compact = (value: string): string => onlyText(value).replace(/\s+/g, '');

let synonyms: Map<string, Set<string>> | undefined;
function synonymIndex(): Map<string, Set<string>> {
  if (synonyms) return synonyms;
  const index = new Map<string, Set<string>>();
  for (const group of SYNONYM_GROUPS) {
    const variants = new Set(group.flatMap((word) => [onlyText(word), compact(word)]).filter(Boolean));
    for (const variant of variants) {
      const bucket = index.get(variant) ?? new Set<string>();
      for (const other of variants) bucket.add(other);
      index.set(variant, bucket);
    }
  }
  synonyms = index;
  return index;
}

/** 切词：空白分隔，成对引号内视为一个短语；全角空格由 NFKC 转成半角。 */
export function tokenize(query: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /"([^"]*)"|([^\s"]+)/g;
  for (const match of query.normalize('NFKC').matchAll(pattern)) {
    const phrase = match[1] !== undefined;
    const raw = (phrase ? match[1] : match[2] ?? '').trim();
    const text = onlyText(raw);
    if (text) tokens.push({ raw, text, phrase });
  }
  return tokens;
}

interface Field {
  name: string;
  weight: number;
  text: string;
  compactText: string;
}

function fieldsOf(paper: LibraryPaper): Field[] {
  const raw: Array<[string, number, string]> = [
    ['literature_id', 100, String(paper.literature_id ?? '')],
    ['doi', 60, String(paper.doi ?? '')],
    ['title', 40, String(paper.title ?? '')],
    ['titleZh', 30, String(paper.titleZh ?? '')],
    ['authors', 20, (Array.isArray(paper.authors) ? paper.authors.map(String) : []).join(' ')],
    ['venue', 15, String(paper.venue ?? '') === '待核实' ? '' : String(paper.venue ?? '')],
    ['abstract', 12, String(paper.abstract ?? '')],
    ['file', 4, `${String(paper.file ?? '')} ${String(paper.category ?? '')} ${String(paper.subcategory ?? '')}`],
  ];
  return raw.map(([name, weight, value]) => {
    const text = onlyText(value);
    return { name, weight, text, compactText: text.replace(/\s+/g, '') };
  });
}

/** 词的任一写法出现在字段中即算命中；短语按连续文本比对。 */
function hitsField(field: Field, token: Token): boolean {
  if (!field.text) return false;
  if (token.phrase) return field.text.includes(token.text);
  if (field.text.includes(token.text)) return true;
  // 编号、DOI 这类无空格字段用紧凑写法再比一次。
  const key = compact(token.text);
  if (key && field.compactText.includes(key)) return true;
  return false;
}

/** 只对含中文且长度超过 4 的词取片段，避免英文短词被拆碎。 */
function chineseFragments(text: string): string[] {
  if (!CJK.test(text) || [...text].length <= 4) return [];
  const chars = [...text];
  const fragments = new Set<string>();
  for (let size = chars.length - 1; size >= 2; size--) {
    for (let start = 0; start + size <= chars.length; start++) fragments.add(chars.slice(start, start + size).join(''));
  }
  return [...fragments].sort((a, b) => b.length - a.length).slice(0, 12);
}

/** 同义词表里的中文术语，长的优先，用于拆开没有分词器处理的中文长词。 */
const CJK_TERMS: readonly string[] = SYNONYM_GROUPS
  .flatMap((group) => group.filter((word) => CJK.test(word))).sort((a, b) => b.length - a.length);

/** 中文长词按已知术语拆成多个子词；拆不出两个就保留整词。 */
export function splitChineseTokens(tokens: Token[]): Token[] {
  return tokens.flatMap((token) => {
    if (token.phrase || !CJK.test(token.text) || [...token.text].length <= 2) return [token];
    const parts: Token[] = [];
    let rest = token.text;
    while (rest.length) {
      const term = CJK_TERMS.find((candidate) => rest.startsWith(candidate));
      if (!term) { rest = rest.slice(1); continue; }
      parts.push({ raw: token.raw, text: term, phrase: false });
      rest = rest.slice(term.length);
    }
    return parts.length >= 2 ? parts : [token];
  });
}

function variantsOf(token: Token): string[] {
  const index = synonymIndex();
  return [token.text, ...(index.get(token.text) ?? index.get(compact(token.text)) ?? [])];
}

function matchPaper(paper: LibraryPaper, tokens: Token[]): { score: number; matched: string[]; hits: number } {
  const fields = fieldsOf(paper);
  let score = 0;
  let hits = 0;
  const matched: string[] = [];
  for (const token of tokens) {
    const variants = variantsOf(token);
    let best = 0;
    for (const variant of variants) {
      const probe: Token = { raw: token.raw, text: variant, phrase: token.phrase };
      for (const field of fields) {
        if (field.weight > best && hitsField(field, probe)) best = field.weight;
      }
    }
    if (best > 0) {
      score += best;
      hits += 1;
      matched.push(token.raw);
    }
  }
  return { score, matched, hits };
}

const idNumber = (paper: LibraryPaper): number => {
  const match = /^L(\d+)$/i.exec(String(paper.literature_id ?? ''));
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
};
const yearOf = (paper: LibraryPaper): number => {
  const year = typeof paper.year === 'number' ? paper.year : Number.parseInt(String(paper.year ?? ''), 10);
  return Number.isFinite(year) ? year : 0;
};

/** 总分降序、年份降序、编号升序，保证结果稳定可复现。 */
function compare(a: LocalSearchHit, b: LocalSearchHit): number {
  return b.score - a.score || yearOf(b.paper) - yearOf(a.paper) || idNumber(a.paper) - idNumber(b.paper);
}

export function searchLocalPapers(papers: LibraryPaper[], query: string): LocalSearchHit[] {
  const tokens = splitChineseTokens(tokenize(query));
  if (!tokens.length) return [];
  const ranked = papers.map((paper) => ({ paper, ...matchPaper(paper, tokens) }));
  const strict = ranked.filter((hit) => hit.hits === tokens.length);
  // 严格 AND 无结果时按多数词回落，避免中文多词查询因一个词缺失就整体落空。
  const useStrict = strict.length > 0;
  const chosen = useStrict ? strict : ranked.filter((hit) => hit.hits >= Math.ceil(tokens.length * 0.6));
  return chosen
    .map(({ paper, score, matched }) => ({ paper, score, matched, partial: !useStrict }))
    .sort(compare);
}

function integer(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name}须为${min}至${max}的整数。`);
  }
  return value;
}

/** 校验、排序与分页；工具层只负责把结果序列化。 */
export function localSearchPage(papers: LibraryPaper[], query: unknown, limit?: unknown, offset?: unknown): LocalSearchPage {
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text) throw new Error('检索词不能为空。');
  if (text.length > MAX_QUERY) throw new Error(`检索词不能超过${MAX_QUERY}个字符。`);
  const tokens = splitChineseTokens(tokenize(text));
  if (!tokens.length) throw new Error('检索词不能为空。');
  if (tokens.length > MAX_TERMS) throw new Error(`检索词最多${MAX_TERMS}个。`);
  const size = integer(limit, '每页条数', 1, MAX_LIMIT, 20);
  const start = integer(offset, '偏移量', 0, MAX_OFFSET, 0);
  const all = searchLocalPapers(papers, text);
  const partial = all.length > 0 && all.every((hit) => hit.partial);
  const page = all.slice(start, start + size);
  return {
    query: text, total: all.length, returned: page.length, offset: start,
    nextOffset: start + page.length < all.length ? start + page.length : null, partial, hits: page,
  };
}

/** 供工具层裁剪字段，避免把 readStatus 之类的界面状态带进对话。 */
export function presentHit(hit: LocalSearchHit): Record<string, unknown> {
  const { paper } = hit;
  return {
    literature_id: String(paper.literature_id ?? ''), title: String(paper.title ?? ''),
    titleZh: String(paper.titleZh ?? ''), authors: Array.isArray(paper.authors) ? paper.authors.map(String) : [],
    year: paper.year ?? '', doi: String(paper.doi ?? ''), venue: String(paper.venue ?? ''),
    abstract: String(paper.abstract ?? ''), abstractSource: String(paper.abstractSource ?? ''),
    file: String(paper.file ?? ''),
    category: [paper.category, paper.subcategory].filter(Boolean).join('/'),
    score: hit.score, matched: hit.matched, partial: hit.partial,
  };
}
