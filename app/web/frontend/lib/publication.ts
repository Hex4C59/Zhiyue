import { shallowReactive } from 'vue';
import { paperDoi, type Publication } from '../../shared/publication.js';

const known = shallowReactive(new Map<string, Publication | null>());
const key = (doi: string) => `zhiyue:publication:v1:${doi}`;

function isPublication(value: unknown, doi: string): value is Publication {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return item.doi === doi && ['title', 'venue', 'year', 'volume', 'issue', 'pages', 'checkedAt']
    .every(field => typeof item[field] === 'string') && Number.isFinite(Date.parse(String(item.checkedAt))) &&
    Array.isArray(item.authors) && item.authors.every(author => typeof author === 'string') &&
    [item.citedBy, item.references].every(n => n === null || typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
}

export function cachedPublication(value: unknown): Publication | null {
  const doi = paperDoi(value);
  if (!doi) return null;
  if (known.has(doi)) return known.get(doi) ?? null;
  let data: Publication | null = null;
  try {
    const item = JSON.parse(localStorage.getItem(key(doi)) || 'null');
    if (isPublication(item, doi)) data = item;
  } catch { /* 本地缓存不可读时仍可手动联网查询。 */ }
  known.set(doi, data);
  return data;
}

export function rememberPublication(data: Publication): void {
  known.set(data.doi, data);
  try { localStorage.setItem(key(data.doi), JSON.stringify(data)); } catch { /* 当前窗口仍可使用查询结果。 */ }
}

export function paperPublication(paper: { doi?: unknown; publication?: unknown }): Publication | null {
  const doi = paperDoi(paper.doi);
  const local = cachedPublication(doi);
  if (!doi || !isPublication(paper.publication, doi)) return local;
  return local && Date.parse(local.checkedAt) >= Date.parse(paper.publication.checkedAt) ? local : paper.publication;
}

type PublicationPaper = { doi?: unknown; venue?: unknown; publication?: unknown };

export function publicationVenue(paper: PublicationPaper): string {
  for (const value of [paperPublication(paper)?.venue, paper.venue]) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (name && name !== '待核实') return name;
  }
  return '';
}

export function venueLabel(paper: PublicationPaper): string {
  return publicationVenue(paper) || '期刊或会议待补充';
}
