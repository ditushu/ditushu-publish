import { createHash } from 'node:crypto';
import { pinyin } from 'pinyin-pro';

export const LIMITS = {
  fieldId: 16,
  fieldTitle: 16,
  tableId: 32,
  bookTitle: 128,
  bookSummary: 64,
  description: 40000,
};

const TOKEN_SPLIT = /[\s\-_/\\.,，、。；;:：()（）\[\]【】{}<>《》|=+]+/u;
const HAN_RE = /[\u3400-\u9fff]/u;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;

/** Split a title into id-friendly pinyin/ASCII syllables. */
export function syllables(text) {
  const out = [];
  for (const token of String(text ?? '').split(TOKEN_SPLIT).filter(Boolean)) {
    let han = '';
    let ascii = '';
    const flushHan = () => {
      if (!han) return;
      let pieces;
      try {
        pieces = pinyin(han, { toneType: 'none', type: 'array', v: true });
      } catch {
        pieces = [];
      }
      for (const piece of pieces) {
        const clean = String(piece).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/ü/g, 'yu');
        if (clean) out.push(clean);
      }
      han = '';
    };
    const flushAscii = () => {
      if (!ascii) return;
      out.push(ascii.toLowerCase());
      ascii = '';
    };
    for (const char of Array.from(token)) {
      if (HAN_RE.test(char)) {
        flushAscii();
        han += char;
      } else if (ASCII_ALNUM_RE.test(char)) {
        flushHan();
        ascii += char;
      } else {
        flushHan();
        flushAscii();
      }
    }
    flushHan();
    flushAscii();
  }
  return out;
}

function joinWithin(parts, maxLength) {
  let result = '';
  for (const part of parts) {
    if (!part) continue;
    const next = result ? `${result}_${part}` : part;
    if (Array.from(next).length > maxLength) break;
    result = next;
  }
  return result;
}

/** Turn a label into a valid lower-case identifier starting with a letter. */
export function slugify(text, options = {}) {
  const maxLength = options.maxLength ?? LIMITS.fieldId;
  const prefix = options.prefix ?? 'item';
  const tokens = String(text ?? '').split(TOKEN_SPLIT).filter(Boolean);
  let id = '';
  if (tokens.length > 1) {
    const twoEach = [];
    for (const token of tokens) {
      const parts = syllables(token);
      if (parts.length > 0) twoEach.push(...parts.slice(0, 2));
    }
    id = joinWithin(twoEach, maxLength);
    if (!id) {
      const oneEach = [];
      for (const token of tokens) {
        const parts = syllables(token);
        if (parts.length > 0) oneEach.push(parts[0]);
      }
      id = joinWithin(oneEach, maxLength);
    }
  } else {
    id = joinWithin(syllables(text), maxLength);
  }
  id = id.replace(/[^a-z0-9_]/g, '').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (!id) id = String(prefix || 'item').toLowerCase().replace(/[^a-z0-9_]/g, '') || 'item';
  if (!/^[a-z]/.test(id)) id = `${String(prefix || 'item').toLowerCase().replace(/[^a-z0-9_]/g, '') || 'item'}_${id}`;
  if (Array.from(id).length > maxLength) {
    id = Array.from(id).slice(0, maxLength).join('').replace(/_+$/g, '');
  }
  return id;
}

/** Make an id unique within a set, keeping the platform's regex and length limits. */
export function uniqueId(base, used, maxLength = LIMITS.fieldId, prefix = 'item') {
  let raw = base && /^[a-z][a-z0-9_]*$/.test(base)
    ? base
    : slugify(base || prefix, { maxLength, prefix });
  raw = Array.from(raw).slice(0, maxLength).join('').replace(/_+$/g, '');
  if (!raw) raw = String(prefix || 'item').toLowerCase().replace(/[^a-z0-9_]/g, '') || 'item';
  let candidate = raw;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  for (let n = 2; n < 10000; n += 1) {
    const suffix = `_${n}`;
    const room = Math.max(1, maxLength - Array.from(suffix).length);
    candidate = `${Array.from(raw).slice(0, room).join('').replace(/_+$/g, '')}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  throw new Error(`Unable to allocate a unique id for ${base}`);
}

export function isValidTableId(id) {
  return typeof id === 'string'
    && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(id)
    && id.length <= LIMITS.tableId
    && !id.includes('__')
    && !['edges', 'documents', 'structure'].includes(id);
}

export function isValidFieldId(id) {
  return typeof id === 'string'
    && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(id)
    && id.length <= LIMITS.fieldId
    && !id.includes('__');
}

export function cleanText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return value;
  const text = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  return text === '' ? null : text;
}

export function normalizeHeader(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

export function uniqueHeaders(headers) {
  const used = new Set();
  const result = [];
  for (const original of headers) {
    let base = normalizeHeader(original) || '未命名列';
    if (Array.from(base).length > 40) base = Array.from(base).slice(0, 40).join('');
    let candidate = base;
    let n = 2;
    while (used.has(candidate)) {
      candidate = `${base} (${n})`;
      n += 1;
    }
    used.add(candidate);
    result.push(candidate);
  }
  return result;
}

export function truncateText(value, maxLength) {
  const text = String(value ?? '');
  if (Array.from(text).length <= maxLength) return text;
  return Array.from(text).slice(0, maxLength).join('');
}

export function uniqueTitle(title, used, maxLength = LIMITS.fieldTitle) {
  const base = truncateText(normalizeHeader(title) || '未命名', maxLength);
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    const suffix = ` (${n})`;
    const room = Math.max(1, maxLength - Array.from(suffix).length);
    candidate = `${Array.from(base).slice(0, room).join('')}${suffix}`;
    n += 1;
  }
  used.add(candidate);
  return candidate;
}

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeHtml(value) {
  return String(value)
    .replace(/<(script|style|iframe|object|embed|template)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed)\b[^>]*\/?>/gi, '')
    .replace(/\son\w+\s*=\s*(".*?"|'.*?'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[\s\S]*?\2/gi, '$1="#"');
}

export function looksLikeHtml(value) {
  return /<\/?(?:p|h[1-6]|ul|ol|li|table|thead|tbody|tr|td|th|strong|b|em|i|a|br|figure|img|blockquote|div|span)\b/i.test(String(value ?? ''));
}

/** Convert plain text to a small, safe rich-text HTML fragment. */
export function textToHtml(value) {
  const raw = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!raw) return '';
  if (looksLikeHtml(raw)) return sanitizeHtml(raw);
  const blocks = raw.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  return blocks.map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`).join('');
}

export function htmlToText(value) {
  return String(value ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(?:p|div|li|tr|h[1-6]|figure|blockquote)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function plainTextToSummary(value, maxLength = LIMITS.bookSummary) {
  const text = htmlToText(value).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  const cut = chars.slice(0, maxLength);
  const punctuation = cut.map((char, index) => ('。；;！？!?.，,'.includes(char) ? index : -1)).filter((index) => index >= 0);
  const lastPunctuation = punctuation.length > 0 ? punctuation[punctuation.length - 1] : -1;
  if (lastPunctuation >= Math.floor(maxLength * 0.55)) {
    return `${cut.slice(0, lastPunctuation + 1).join('').replace(/[，,、；;]$/u, '')}`;
  }
  return `${cut.slice(0, Math.max(1, maxLength - 1)).join('')}…`;
}

export function normalizeSummary(value, maxLength = LIMITS.bookSummary) {
  const text = htmlToText(value).replace(/\s+/g, ' ').trim();
  return truncateText(text, maxLength);
}

export function deriveTitleFromDescription(value) {
  const text = htmlToText(value);
  const first = text.split(/\n+/).map((line) => line.trim()).find(Boolean) ?? '';
  let title = first.replace(/简介$/u, '').trim();
  title = title.replace(/^[《【\[(（\s]+/u, '').replace(/[》】\])）\s]+$/u, '');
  return truncateText(title, LIMITS.bookTitle);
}

/** Pick a short summary from the first substantive paragraph of an introduction. */
export function summaryFromDescriptionText(value, knownTitle = '', maxLength = LIMITS.bookSummary) {
  const text = htmlToText(value);
  const paragraphs = text.split(/\n{2,}/).map((paragraph) => paragraph.replace(/\s+/g, ' ').trim()).filter(Boolean);
  let chosen = paragraphs[0] ?? '';
  if (paragraphs.length > 1) {
    const first = paragraphs[0];
    const looksLikeTitle = first.length <= 80
      && (!knownTitle || first.includes(knownTitle) || knownTitle.includes(first) || /^[《【]/.test(first) || /简介$/u.test(first))
      && !/[。.!?！？；;]$/u.test(first);
    if (looksLikeTitle) chosen = paragraphs.slice(1).find((paragraph) => paragraph.length > 20) ?? paragraphs[1] ?? first;
  }
  return plainTextToSummary(chosen || knownTitle, maxLength);
}

export function formatDateParts(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseDateOnly(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return formatDateParts(value);
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 20000 && value < 80000) {
      const date = new Date(Date.UTC(1899, 11, 30) + value * 86400000);
      if (!Number.isNaN(date.getTime())) return formatDateParts(date);
    }
    return null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  let match = text.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?(?:\s+.*)?$/u);
  if (!match) match = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() + 1 !== m || date.getDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseDateTime(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e11) return Math.trunc(value);
    if (value > 1e9) return Math.trunc(value * 1000);
    if (value > 20000 && value < 80000) return Math.trunc(new Date(Date.UTC(1899, 11, 30) + value * 86400000).getTime());
    return null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const dateOnly = parseDateOnly(text);
  if (dateOnly) {
    const parsed = new Date(`${dateOnly}T00:00:00`);
    return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
}

export function parseNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim().replace(/,/g, '').replace(/，/g, '');
    if (!text) return null;
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
    const number = Number(text);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

export function parseBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (['是', '真', 'true', 'yes', 'y', '1'].includes(text)) return true;
  if (['否', '假', 'false', 'no', 'n', '0'].includes(text)) return false;
  return null;
}

export function splitMultiValue(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => splitMultiValue(item));
  }
  if (typeof value === 'string') {
    return value.split(/[,，、;；|/\n]+/u).map((item) => item.trim()).filter(Boolean);
  }
  const text = String(value).trim();
  return text ? [text] : [];
}

export function isGeometryObject(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.type === 'string'
    && (value.type === 'GeometryCollection' || Array.isArray(value.coordinates));
}

export function geometryFamily(type) {
  if (type === 'Point' || type === 'MultiPoint') return 'point';
  if (type === 'LineString' || type === 'MultiLineString') return 'linestring';
  if (type === 'Polygon' || type === 'MultiPolygon') return 'polygon';
  if (type === 'GeometryCollection') return 'geojson';
  return 'geojson';
}

export function fieldTypeForGeometryType(type) {
  const family = geometryFamily(type);
  return family === 'point' ? 'point' : family === 'linestring' ? 'linestring' : family === 'polygon' ? 'polygon' : 'geojson';
}

export function geometryCompatible(fieldType, geometry) {
  if (!isGeometryObject(geometry)) return false;
  if (fieldType === 'geojson') return true;
  const type = geometry.type;
  if (fieldType === 'point' || fieldType === 'mark') return type === 'Point' || type === 'MultiPoint';
  if (fieldType === 'linestring') return type === 'LineString' || type === 'MultiLineString';
  if (fieldType === 'polygon') return type === 'Polygon' || type === 'MultiPolygon';
  return false;
}

export function hashText(value, length = 16) {
  return createHash('sha1').update(String(value)).digest('hex').slice(0, length);
}

export function shortHash(value, length = 12) {
  return hashText(value, length);
}

export function nowStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function formatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} 秒`;
  return `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
}

export function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function asError(value) {
  if (value instanceof Error) return value;
  return new Error(String(value));
}
