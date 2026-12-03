/**
 * 识别译文首页的题名、署名、单位和出版信息，并按原始结构选择版式。
 *
 * 不同出版社、会议和期刊的首页差异很大，同一会议不同年份也可能换版，因此判断依据是
 * 分栏后的行结构（刊头、逐作者卡片、分组署名、单一作者块），而不是刊名或会议名。
 * 无法确认结构时返回 null，由调用方按普通正文显示。
 */

export type FrontLayout = 'proceedings' | 'cards' | 'byline' | 'article';

export interface FrontGroup {
  authors: string;
  affiliations: string[];
  contacts: string[];
}

export interface FrontCard {
  name: string;
  affiliation: string;
  contacts: string[];
}

export type FrontBlock =
  | { type: 'banner'; text: string }
  | { type: 'media'; text: string }
  | { type: 'title'; text: string }
  | { type: 'group'; group: FrontGroup }
  | { type: 'card'; card: FrontCard }
  | { type: 'note'; text: string; date: boolean };

export interface FrontPage {
  layout: FrontLayout;
  blocks: FrontBlock[];
  title: string;
  authors: string[];
  affiliations: string[];
  contacts: string[];
  groups: FrontGroup[];
  cards: FrontCard[];
  notes: string[];
  /** 正文第一行的索引：摘要或第一个正文章节。 */
  end: number;
}

const MAX_BANNER = 8;
const MAX_ROWS = 24;
const MAX_ROW_CHARS = 600;

const H1 = /^#\s+(\S.*)$/;
const HEADING = /^#{1,6}\s+(.+)$/;
const IMAGE_ONLY = /^!\[[^\]]*\]\([^)\s]*(?:\s+"[^"]*")?\)$/;
const ARTICLE_INFO =
  /^(?:\*{1,2})?(?:a\s*r\s*t\s*i\s*c\s*l\s*e\s+i\s*n\s*f\s*o|article\s+info(?:rmation)?|文章信息)(?:\*{1,2})?$/i;
// 刊名、DOI、收稿日期等版式信息不是正文。
const FURNITURE =
  /doi|issn|isbn|journal|conference|proceedings|symposium|workshop|available\s+online|sciencedirect|springer|elsevier|wiley|ieee|acm|copyright|©|original\s+(?:paper|article)|review\s+(?:article|paper)|research\s+article|open\s+access|原创(?:论文|文章)|研究论文|综述|数据描述符|收录|刊|会议/iu;
const HISTORY =
  /^(?:\*{1,2})?(?:a\s*r\s*t\s*i\s*c\s*l\s*e\s+h\s*i\s*s\s*t\s*o\s*r\s*y|文章历史|收稿|(?:received|revised|accepted|available\s+online)\b|©|copyright)/iu;
const TYPE_LABEL =
  /^(?:\*{1,2})?(?:original\s+(?:paper|article|research)|review\s+article|research\s+article|short\s+(?:paper|communication)|open\s+access|数据描述符|原创(?:论文|文章)|研究论文|综述|论文|会议论文|期刊论文)(?:\*{1,2})?$/iu;
const STOP =
  /^(?:\*{1,2}|_{1,2})?[【\[]?\s*(?:摘\s*要|关键词|abstract|summary|key\s*words?|index\s+terms?)(?![\p{L}\p{N}])/iu;
const KEYWORDS = /^(?:\*{1,2})?(?:keywords?|key\s+words|关键词)(?![\p{L}\p{N}])/iu;
const AFFILIATION_HINT =
  /(?:^|[^a-z])(?:school|department|dept\.?|university|institute|laboratory|faculty|college|universit[éy]|école|ecole|hospital|academy|research\s+institute)\b|大学|学院|研究院|研究所|实验室|医院/iu;
const COUNTRY =
  /(?:China|USA|U\.S\.A\.|United States|UK|United Kingdom|France|Germany|Italy|Japan|Korea|Taiwan|Hong\s+Kong|Canada|Australia|Singapore|Netherlands|Spain|Brazil|India)\b|中国|美国|英国|法国|德国|日本|韩国|台湾|香港|加拿大|澳大利亚/iu;
const MARKED_AFFILIATION = /^(?:<sup>\s*[\w*†‡∗]+\s*<\/sup>|[\da-z][.)]\s|\d+\.\s*[^\d\s])/iu;
const DOI_ONLY = /^(?:https?:\/\/(?:dx\.)?doi\.org\/\S+|doi[:\s]\s*\S+)$/i;
const DATE_LINE =
  /^(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}|\d{4}\s*年\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?|\d{4}-\d{2}-\d{2}|.*(?:收稿|修回|录用|在线发表).*)$/iu;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const CONTACT_LABEL = /^(?:correspond|author|authors|e-?mail|contact|通讯|通信|联系)/iu;
const AFFILIATION_LABEL = /^(?:作者单位|作者信息|authors?'?\s*(?:affiliations?|addresses?)|affiliations?)\s*[:：]/iu;
const BOLD_LEAD = /^\s*(?:\*\*|<strong>)([\s\S]+?)(?:\*\*|<\/strong>)\s*([\s\S]*)$/;

/** 去掉行内排版标签，得到用于判断的纯文本。 */
const plain = (text: string): string =>
  text
    .replace(/<sup>[\s\S]*?<\/sup>/gi, '')
    .replace(/<\/?(?:strong|em|b|i|sub|u)>/gi, '')
    .replace(/\*\*|__/g, '')
    .replace(/<[^>]+>/g, '')
    .trim();

// 作者姓名后的单位标记（a、1,2、∗、†、-）不是姓名的一部分。
const MARKER_TOKEN = /^(?:[*†‡∗·]+|[-–—]+|[a-z](?:,[a-z])*|\d+(?:,\d+)*[†‡∗*]?|[\d,]+[a-z]|[†‡∗*]+\d*)$/i;
const NAME_PART = /^(?:\p{Lu}[\p{L}\p{M}'’.·-]*(?:\s+\p{L}[\p{L}\p{M}'’.·-]*){0,4})$/u;

function nameCandidate(part: string): string | null {
  const tokens = part.trim().split(/\s+/).filter(Boolean);
  while (tokens.length && MARKER_TOKEN.test(tokens.at(-1) as string)) tokens.pop();
  const text = tokens.join(' ');
  return tokens.length && NAME_PART.test(text) ? text : null;
}

/** 拆分一行署名；含无法解释的片段时返回 null。 */
function readNames(text: string, known: string[] = []): string[] | null {
  const body = plain(text);
  if (!body || body.length > 320 || /@|\d/u.test(body)) return null;
  // 院系、城市和国家不是人名。
  if (AFFILIATION_HINT.test(body) || COUNTRY.test(body) || FURNITURE.test(body)) return null;
  if (/^[\u4e00-\u9fff·]{2,6}$/u.test(body.replace(/\s+/g, ''))) return [body.replace(/\s+/g, '')];
  // 中文署名常用空格分隔，没有标点；只在书目姓名能对上时采用。
  if (known.some((author) => /[\u4e00-\u9fff]/u.test(author))) {
    const han = body.split(/\s+/).filter((part) => /^[\u4e00-\u9fff·]{2,6}$/u.test(part));
    if (han.length && han.join(' ') === body.replace(/\s+/g, ' ')) {
      return han;
    }
  }
  const parts = body.split(/\s*(?:,|;|，|；|&|\band\b|·)\s*/i)
    .filter((part) => part.split(/\s+/).some((token) => !MARKER_TOKEN.test(token)));
  if (!parts.length) return null;
  const names = parts.map((part) => nameCandidate(part));
  return names.every(Boolean) ? names as string[] : null;
}

const nameKey = (text: string): string =>
  plain(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}]+/gu, '');

const tokensOf = (text: string): string[] => nameKey(text).match(/[a-z]+/gu) || [];

function nameMatches(candidate: string, known: string): boolean {
  const left = tokensOf(candidate);
  const right = tokensOf(known);
  if (!left.length || !right.length) return false;
  if (nameKey(candidate) === nameKey(known)) return true;
  // 缩写（H.M. Fayek）与全名（Haytham Fayek）按首字母缩写比对。
  const initials = (tokens: string[]): string => tokens.map((token) => token[0]).join('');
  if (left.at(-1) === right.at(-1)) {
    return left.length === 1 ? initials(right).startsWith(left[0] as string) : initials(left) === initials(right);
  }
  return false;
}

function authorsKnown(names: string[], known: string[]): boolean {
  return known.length > 0 && names.every((name) => known.some((author) => nameMatches(name, author)));
}

function looksLikeAuthors(names: string[]): boolean {
  return names.length > 0 && names.length <= 32 && names.every((name) => {
    const tokens = name.split(/\s+/);
    return tokens.length <= 5 && /\p{L}/u.test(name);
  });
}

function namesEqual(names: string[], known: string[]): boolean {
  return authorsKnown(names, known);
}

function isFurniture(text: string): boolean {
  return IMAGE_ONLY.test(text) || FURNITURE.test(text)
    || /(?:^|\s)(?:19|20)\d{2}(?:\s|[)（,])/.test(text) || /^\S.*\d+\s*[–-]\s*\d+$/.test(text);
}

/** 题名之前只允许刊头、标识图和栏目名。 */
function isBannerRow(text: string, strict: boolean): boolean {
  if (!text || text.length > 220) return false;
  if (STOP.test(text)) return false;
  if (HISTORY.test(text) || TYPE_LABEL.test(text)) return true;
  if (IMAGE_ONLY.test(text) || DOI_ONLY.test(text)) return true;
  if (/[。！？]/u.test(text) || /^(?:#{1,6}\s|`{3,}|~{3,}|\$\$|\\\[|<table\b|>|\|)/i.test(text)) return false;
  if (/^\s*(?:[-+*]|\d+[.)])\s+/.test(text) && !AFFILIATION_HINT.test(text)) return false;
  return strict ? isFurniture(text) : true;
}

/** 首页信息行；正文长段、列表、表格和公式交给正文渲染。 */
function isMetaRow(text: string): boolean {
  if (!text || text.length > MAX_ROW_CHARS) return false;
  if (/^(?:#{1,6}\s|`{3,}|~{3,}|\$\$|\\\[|\\begin\{|<table\b|>|\|)/i.test(text)) return false;
  if (/^(?:[-+*]\s+)/.test(text)) return false;
  if (/^\d+[.)]\s+/.test(text) && !AFFILIATION_HINT.test(text)) return false;
  if (/^(?:[-*_]\s*){3,}$/.test(text)) return false;
  const body = plain(text);
  if (!body) return false;
  if (/[。！？]/u.test(body)) return false;
  // 英文正文句以句号收尾且明显长于首页信息行。
  return !(/[a-z]{3,}[.!?]$/.test(body) && body.split(/\s+/).length > 12);
}

function nextContent(lines: string[], from: number): number {
  let index = from;
  while (index < lines.length && !(lines[index] ?? '').trim()) index++;
  return index;
}

function cardRow(text: string): FrontCard | null {
  // 纯邮箱行、或多个邮箱并列的行是整组联系方式，不是作者卡片。
  if (!/[\p{L}]{2}/u.test(text.replace(new RegExp(EMAIL.source, 'g'), ''))) return null;
  if ((text.match(new RegExp(EMAIL.source, 'g')) || []).length > 1) return null;
  const match = BOLD_LEAD.exec(text);
  const source = match ? { name: match[1] ?? '', rest: match[2] ?? '' } : { name: '', rest: text };
  if (CONTACT_LABEL.test(source.name)) return null;
  const contacts = [...source.rest.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)].map((item) => item[0]);
  const affiliation = plain(source.rest.replace(EMAIL, '').replace(/[\s,;]+$/g, ''));
  if (!contacts.length && !affiliation) return null;
  if (source.name) return { name: plain(source.name), affiliation, contacts };
  // 无粗体时取邮箱和单位之前的一段作为姓名。
  const head = plain(source.rest.split(/\s{2,}|\s*,\s*/)[0] ?? '');
  return { name: head.slice(0, 60), affiliation, contacts };
}

type MetaKind =
  | { kind: 'card'; card: FrontCard }
  | { kind: 'authors'; text: string; names: string[] }
  | { kind: 'affiliation' | 'contact' | 'note'; text: string };
function classify(text: string, known: string[]): MetaKind {
  if (CONTACT_LABEL.test(text) && !EMAIL.test(text)) return { kind: 'note', text };
  if (ARTICLE_INFO.test(text) || HISTORY.test(text) || TYPE_LABEL.test(text) || DOI_ONLY.test(text)
    || KEYWORDS.test(text)) {
    return { kind: 'note', text };
  }
  // 同一行同时出现姓名、单位和邮箱时按整行卡片显示，名字和单位同属一人。
  const card = text.includes('@') ? cardRow(text) : null;
  if (card) return { kind: 'card', card };
  if (CONTACT_LABEL.test(text) || (/@/u.test(text) && plain(text).length < 200)) return { kind: 'contact', text };
  const names = readNames(text, known);
  if (names && (authorsKnown(names, known) || looksLikeAuthors(names))) return { kind: 'authors', text, names };
  if (AFFILIATION_LABEL.test(text) || AFFILIATION_HINT.test(text)
    || (MARKED_AFFILIATION.test(text) && COUNTRY.test(text))
    || (COUNTRY.test(text) && text.length < 160)) {
    return { kind: 'affiliation', text };
  }
  return { kind: 'note', text };
}
/** 单位行：去掉序号后仍可能是院系名称。 */
function looksLikeAffiliation(text: string): boolean {
  return AFFILIATION_HINT.test(text) || (COUNTRY.test(text) && plain(text).length < 160);
}

function sameAuthor(left: string, right: string): boolean {
  return namesEqual([left], [right]);
}

/**
 * 读取译文首页。`strict` 用于笔记等普通 Markdown，要求出现明确的署名或出版信息才套用版式。
 */
export function readFrontPage(
  lines: string[],
  { authors = [], strict = false }: { authors?: string[]; strict?: boolean } = {},
): FrontPage | null {
  const known = authors.filter(Boolean);
  const banner: string[] = [];
  let titleIndex = -1;
  for (let scan = nextContent(lines, 0); scan < lines.length && banner.length < MAX_BANNER;) {
    const text = (lines[scan] ?? '').trim();
    if (!text) break;
    if (H1.test(text)) {
      titleIndex = scan;
      break;
    }
    if (!isBannerRow(text, strict)) break;
    banner.push(text);
    scan = nextContent(lines, scan + 1);
  }
  if (titleIndex < 0) return null;
  const title = H1.exec((lines[titleIndex] ?? '').trim())?.[1]?.trim() ?? '';

  const rows: Array<{ text: string; media: boolean }> = [];
  let cursor = nextContent(lines, titleIndex + 1);
  while (cursor < lines.length && rows.length < MAX_ROWS) {
    const raw = (lines[cursor] ?? '').trim();
    if (!raw) break;
    const heading = HEADING.exec(raw);
    if (heading) {
      if (!ARTICLE_INFO.test((heading[1] ?? '').trim())) break;
      rows.push({ text: (heading[1] ?? '').trim(), media: false });
    } else if (STOP.test(raw)) {
      break;
    } else if (isMetaRow(raw)) {
      rows.push({ text: raw, media: IMAGE_ONLY.test(raw) });
    } else {
      break;
    }
    cursor = nextContent(lines, cursor + 1);
  }
  const end = cursor;

  const blocks: FrontBlock[] = banner.map((text) => (
    IMAGE_ONLY.test(text) ? { type: 'media', text } : { type: 'banner', text }
  ));
  blocks.push({ type: 'title', text: title });
  const groups: FrontGroup[] = [];
  const cards: FrontCard[] = [];
  const notes: string[] = [];
  const usedAuthors = new Set<string>();
  let evidence = banner.length > 0;
  for (const row of rows) {
    if (row.media) {
      blocks.push({ type: 'media', text: row.text });
      continue;
    }
    const item = classify(row.text, known);
    if (item.kind === 'card') {
      cards.push(item.card);
      blocks.push({ type: 'card', card: item.card });
      evidence = true;
      continue;
    }
    if (item.kind === 'authors') {
      const current = groups.at(-1);
      // 书目序号把同一组作者拆成多行（如“A, B”与“C”），同组署名紧跟单位之前。
      const alone = item.names.length === 1 && !current?.affiliations.length && !current?.contacts.length;
      if (current && alone && current.authors && !usedAuthors.has(item.names[0] as string)) {
        current.authors += /[,;，；]$/.test(current.authors) ? ` ${item.text}` : `, ${item.text}`;
      } else {
        const created: FrontGroup = { authors: item.text, affiliations: [], contacts: [] };
        groups.push(created);
        blocks.push({ type: 'group', group: created });
        for (const name of item.names) usedAuthors.add(name);
      }
      evidence = true;
      continue;
    }
    if (item.kind === 'affiliation' || item.kind === 'contact') {
      evidence = true;
      const current = groups.at(-1);
      if (current) {
        (item.kind === 'affiliation' ? current.affiliations : current.contacts).push(item.text);
      } else if (item.kind === 'affiliation') {
        const created: FrontGroup = { authors: '', affiliations: [item.text], contacts: [] };
        groups.push(created);
        blocks.push({ type: 'group', group: created });
      } else {
        blocks.push({ type: 'note', text: item.text, date: false });
      }
      continue;
    }
    notes.push(item.text);
    blocks.push({ type: 'note', text: item.text, date: DATE_LINE.test(item.text) });
  }

  // 只有题名的译文按普通标题显示，避免给纯标题页加分隔线和居中排版。
  if (!blocks.some((block) => block.type !== 'title')) return null;
  if (strict && !evidence) return null;

  const detailed = groups.filter((group) => group.affiliations.length || group.contacts.length);
  const layout: FrontLayout = banner.length ? 'proceedings'
    : cards.length >= 2 ? 'cards'
      : detailed.length >= 2 ? 'byline'
        : 'article';
  return {
    layout,
    blocks,
    title,
    authors: groups.map((group) => group.authors).filter(Boolean),
    affiliations: groups.flatMap((group) => group.affiliations),
    contacts: groups.flatMap((group) => group.contacts),
    groups,
    cards,
    notes,
    end: Math.max(end, titleIndex + 1),
  };
}

export { looksLikeAffiliation, sameAuthor };
