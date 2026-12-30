import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { InputError, DitushuError, SessionExpiredError, describeError, isAbortError } from './errors.js';
import { cleanDatasetForPlan, loadSourceDataset } from './data.js';
import {
  formatDateParts,
  geometryCompatible,
  hashText,
  isGeometryObject,
  parseBoolean,
  parseDateOnly,
  parseDateTime,
  parseNumber,
  splitMultiValue,
  textToHtml,
  truncateText,
} from './util.js';

const RELATED_TYPES = new Set(['foreign', 'm2m']);
const GEOMETRY_TYPES = new Set(['point', 'linestring', 'polygon', 'geojson', 'mark']);
const FILE_OBJECT_TYPES = new Set(['image', 'video', 'document', 'map', 'file']);
const ERROR_SAMPLE_LIMIT = 200;
const WARNING_SAMPLE_LIMIT = 100;
const CHECKPOINT_ROWS = 50;

function abortError(message = '上传已取消') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function checkAbort(signal) {
  if (signal?.aborted) throw abortError();
}

function canonical(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return { __date: value.getTime() };
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) result[key] = canonical(value[key]);
    return result;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

/** Stable fingerprint of the record content used by a publish plan. */
export function datasetFingerprint(dataset) {
  return hashText(JSON.stringify({
    headers: dataset.headers,
    rows: dataset.rows.map((row) => row.map(canonical)),
    geometry: dataset.geometry ? dataset.geometry.map(canonical) : null,
  }), 32);
}

function normalizeLabel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    return text === '' ? null : text;
  }
  if (value instanceof Date) return formatDateParts(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return null;
    }
  }
  return String(value);
}

function fieldLabels(field, value) {
  if (value === null || value === undefined) return [];
  if (field.type === 'm2m') {
    const labels = splitMultiValue(value).map(normalizeLabel).filter(Boolean);
    return [...new Set(labels)];
  }
  const first = Array.isArray(value) ? value[0] : value;
  const label = normalizeLabel(first);
  return label === null ? [] : [label];
}

function dictionaryRecordId(tableId, label) {
  return `d${hashText(`${tableId}\u0000${label}`, 20)}`;
}

function shortValue(value, limit = 40) {
  if (value === null || value === undefined) return '空';
  if (value instanceof Date) return formatDateParts(value);
  if (typeof value === 'object') {
    try {
      return truncateText(JSON.stringify(value), limit);
    } catch {
      return '[对象]';
    }
  }
  return truncateText(String(value).replace(/\s+/g, ' '), limit);
}

function conversionIssue(field, raw, expected) {
  return `字段「${field.title}」的值「${shortValue(raw)}」无法转换为${expected}`;
}

function convertGeometry(field, raw) {
  let geometry = raw;
  if (geometry && typeof geometry === 'object' && geometry.type === 'Feature') geometry = geometry.geometry;
  if (geometry === null || geometry === undefined) return { value: null };
  if (!isGeometryObject(geometry)) {
    return { issue: `字段「${field.title}」不是有效的 GeoJSON 几何对象` };
  }
  if (!geometryCompatible(field.type, geometry)) {
    return { issue: `字段「${field.title}」需要 ${field.type} 类型，但数据是 ${geometry.type}` };
  }
  return { value: geometry };
}

function convertFileValue(type, raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { value: raw };
  const text = normalizeLabel(raw);
  if (!text) return { value: null };
  const format = (() => {
    const match = /\.([a-zA-Z0-9]+)(?:\?.*)?$/.exec(text);
    return match ? match[1].toLowerCase() : '';
  })();
  if (type === 'image') return { value: { src: text } };
  if (type === 'video') return { value: { src: text } };
  if (type === 'map') return { value: { name: '', format: 'ageeye', size: 0, src: text } };
  return { value: { name: '', format, size: 0, src: text } };
}

function convertScalar(field, raw) {
  if (raw === null || raw === undefined) return { value: null };
  if (typeof raw === 'string' && raw.trim() === '') return { value: null };
  if (RELATED_TYPES.has(field.type) || GEOMETRY_TYPES.has(field.type)) return { value: null };
  switch (field.type) {
    case 'string': {
      if (raw instanceof Date) {
        const value = formatDateParts(raw);
        return value ? { value } : { issue: conversionIssue(field, raw, 'string') };
      }
      if (typeof raw === 'boolean') return { value: raw ? '是' : '否' };
      if (typeof raw === 'number') {
        return Number.isFinite(raw) ? { value: String(raw) } : { value: null };
      }
      if (typeof raw === 'string') return { value: raw.trim() || null };
      if (typeof raw === 'object') {
        try {
          return { value: JSON.stringify(raw) };
        } catch {
          return { value: null, issue: conversionIssue(field, raw, 'string') };
        }
      }
      return { value: String(raw) };
    }
    case 'text': {
      const text = raw instanceof Date ? formatDateParts(raw) : typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
      if (!text) return { value: null };
      return { value: textToHtml(text) };
    }
    case 'url': {
      const text = normalizeLabel(raw);
      return text ? { value: text } : { value: null };
    }
    case 'int': {
      const number = parseNumber(raw);
      if (number === null || !Number.isInteger(number)) return { value: null, issue: conversionIssue(field, raw, '整数') };
      return { value: number };
    }
    case 'float': {
      const number = parseNumber(raw);
      if (number === null) return { value: null, issue: conversionIssue(field, raw, '数字') };
      return { value: number };
    }
    case 'year': {
      const number = parseNumber(raw);
      if (number === null || !Number.isInteger(number)) return { value: null, issue: conversionIssue(field, raw, '年份') };
      return { value: number };
    }
    case 'date': {
      const text = parseDateOnly(raw);
      if (text === null) return { value: null, issue: conversionIssue(field, raw, '日期') };
      return { value: text };
    }
    case 'datetime': {
      const value = parseDateTime(raw);
      if (value === null) return { value: null, issue: conversionIssue(field, raw, '日期时间') };
      return { value };
    }
    case 'boolean': {
      const value = parseBoolean(raw);
      if (value === null) return { value: null, issue: conversionIssue(field, raw, '布尔值') };
      return { value };
    }
    case 'array': {
      const labels = (Array.isArray(raw) ? raw : splitMultiValue(raw)).map(normalizeLabel).filter(Boolean);
      return labels.length > 0 ? { value: labels } : { value: null };
    }
    case 'color': {
      const text = normalizeLabel(raw);
      return text ? { value: text } : { value: null };
    }
    case 'json':
    case 'xml': {
      if (typeof raw === 'string') return { value: raw.trim() || null };
      try {
        return { value: JSON.stringify(raw) };
      } catch {
        return { value: null, issue: conversionIssue(field, raw, field.type) };
      }
    }
    default:
      if (FILE_OBJECT_TYPES.has(field.type)) return convertFileValue(field.type, raw);
      return { value: null, issue: `不支持的字段类型：${field.type}` };
  }
}

function fieldRawValue(field, dataset, rowIndex, row) {
  if (field.sourceIndex !== undefined && field.sourceIndex !== null) return row[field.sourceIndex];
  if (field.geometry) return dataset.geometry ? dataset.geometry[rowIndex] ?? null : null;
  if (field.generated === 'rowNumber') return `记录 ${dataset.rowNumbers[rowIndex] ?? rowIndex + 1}`;
  return null;
}

function buildRow({ table, dataset, rowIndex, dictionaryMaps }) {
  const row = dataset.rows[rowIndex];
  const rowNumber = dataset.rowNumbers[rowIndex] ?? rowIndex + 1;
  const doc = {};
  const errors = [];
  const warnings = [];
  let hasValue = false;

  for (const field of table.fields) {
    const raw = fieldRawValue(field, dataset, rowIndex, row);
    if (RELATED_TYPES.has(field.type)) {
      const labels = fieldLabels(field, raw);
      if (labels.length === 0) {
        if (field.required) errors.push(`必填字段「${field.title}」为空`);
        continue;
      }
      if (field.book) {
        if (field.type === 'foreign') {
          doc[field.id] = String(labels[0]);
        } else {
          doc[field.id] = [...new Set(labels.map((label) => String(label)))];
        }
        hasValue = true;
        continue;
      }
      const target = dictionaryMaps.get(field.table);
      if (!target) {
        errors.push(`字段「${field.title}」找不到关联字典「${field.table}」`);
        continue;
      }
      if (field.type === 'foreign') {
        const id = target.get(labels[0]);
        if (!id) {
          const message = `字段「${field.title}」的关联值「${shortValue(labels[0])}」没有对应字典记录`;
          if (field.required) errors.push(message);
          else warnings.push(message);
          continue;
        }
        doc[field.id] = id;
        hasValue = true;
      } else {
        const ids = [];
        const missing = [];
        for (const label of labels) {
          const id = target.get(label);
          if (id) ids.push(id);
          else missing.push(label);
        }
        if (missing.length > 0) {
          const message = `字段「${field.title}」的关联值「${shortValue(missing.join('、'))}」没有对应字典记录`;
          if (field.required) errors.push(message);
          else warnings.push(message);
        }
        if (ids.length > 0) {
          doc[field.id] = [...new Set(ids)];
          hasValue = true;
        }
      }
      continue;
    }

    if (GEOMETRY_TYPES.has(field.type)) {
      const converted = convertGeometry(field, raw);
      if (converted.issue) {
        if (field.required) errors.push(converted.issue);
        else warnings.push(converted.issue);
        continue;
      }
      if (converted.value === null) {
        if (field.required) errors.push(`必填字段「${field.title}」为空`);
        continue;
      }
      doc[field.id] = converted.value;
      hasValue = true;
      continue;
    }

    const converted = convertScalar(field, raw);
    if (converted.issue) {
      if (field.required) errors.push(converted.issue);
      else warnings.push(converted.issue);
      continue;
    }
    if (converted.value === null) {
      if (field.required) errors.push(`必填字段「${field.title}」为空`);
      continue;
    }
    doc[field.id] = converted.value;
    hasValue = true;
  }

  if (table.idField) {
    const keyIndex = dataset.headers.indexOf(table.idField);
    const keyValue = keyIndex >= 0 ? row[keyIndex] : fieldRawValue({ sourceColumn: table.idField }, dataset, rowIndex, row);
    if (keyValue === null || keyValue === undefined || String(keyValue).trim() === '') {
      errors.push(`目标表的键字段「${table.idField}」为空`);
    } else {
      doc._id = String(keyValue);
    }
  }
  if (errors.length > 0) return { rowIndex, rowNumber, doc: null, errors, warnings, skipped: false };
  if (!hasValue && !table.idField) return { rowIndex, rowNumber, doc: null, errors: [], warnings, skipped: true };
  if (!table.idField) doc._id = `r${rowIndex + 1}`;
  return { rowIndex, rowNumber, doc, errors: [], warnings, skipped: false };
}

function appendError(progress, entry) {
  if (progress.errors.length < ERROR_SAMPLE_LIMIT) progress.errors.push(entry);
  else progress.errorsTruncated = true;
}

function appendWarning(progress, entry) {
  if (progress.warningSamples.length < WARNING_SAMPLE_LIMIT) progress.warningSamples.push(entry);
  else progress.warningSamplesTruncated = true;
}

async function uploadOne(client, bookId, tableId, doc, signal) {
  try {
    return await client.insertDocument(bookId, tableId, doc, { signal });
  } catch (error) {
    if (isAbortError(error) || error instanceof SessionExpiredError) throw error;
    if (error?.status === 401) throw error;
    if (error?.status === 403) throw error;
    if (error?.status === 404) throw error;
    if (doc?._id && (error?.status === 400 || error?.status === 409 || error?.status >= 500)) {
      try {
        const existing = await client.getDocument(bookId, tableId, doc._id, { signal });
        if (existing) return existing;
      } catch (lookupError) {
        if (isAbortError(lookupError) || lookupError instanceof SessionExpiredError) throw lookupError;
        if (lookupError?.status === 401) throw lookupError;
      }
    }
    throw error;
  }
}

function errorEntry(table, rowNumber, message) {
  return { tableId: table.id, tableTitle: table.title, rowNumber, message };
}

function ensureTableProgress(plan, table, total) {
  plan.progress.tables[table.id] ??= {
    done: 0,
    total,
    uploaded: 0,
    failed: 0,
    skipped: 0,
    warnings: 0,
    errors: [],
    warningSamples: [],
    errorsTruncated: false,
    warningSamplesTruncated: false,
    notes: [],
  };
  return plan.progress.tables[table.id];
}

function ensureDictionaryProgress(plan, table, total) {
  plan.progress.dictionaries[table.id] ??= {
    done: 0,
    total,
    uploaded: 0,
    failed: 0,
    errors: [],
    errorsTruncated: false,
  };
  return plan.progress.dictionaries[table.id];
}

function buildDictionaryLabels(plan, tableMap, datasetsById) {
  const labels = new Map();
  for (const table of plan.schema.tables) {
    if (!table.sourceId || table.dictionary) continue;
    const dataset = datasetsById.get(table.sourceId);
    if (!dataset) continue;
    for (const field of table.fields) {
      if (!RELATED_TYPES.has(field.type)) continue;
      if (field.book) continue;
      const target = tableMap.get(field.table);
      if (!target || !target.dictionary) {
        throw new InputError(`表「${table.title}」的关联字段「${field.title}」目标「${field.table}」不是字典表。`);
      }
      let set = labels.get(target.id);
      if (!set) {
        set = new Set();
        labels.set(target.id, set);
      }
      if (field.sourceIndex === undefined || field.sourceIndex === null) {
        throw new InputError(`关联字段「${field.title}」没有来源列。`);
      }
      for (const row of dataset.rows) {
        for (const label of fieldLabels(field, row[field.sourceIndex])) set.add(label);
      }
    }
  }
  return labels;
}

function cleanNote(note) {
  let text = String(note ?? '');
  if (/<[a-z][\s\S]*>/i.test(text)) {
    const title = text.match(/<title>([^<]+)<\/title>/i)?.[1]?.trim();
    text = title ? `服务器错误页：${title}` : text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return truncateText(text, 220);
}

function batchImportFallbackNote(error, chunkSize = 0) {
  const size = chunkSize > 0 ? `（本批 ${chunkSize} 条）` : '';
  return cleanNote(`批量导入失败${size}，已自动改为逐条录入：${describeError(error)}`);
}

/**
 * Upload the data described by a saved publish plan.
 * Progress is persisted through the supplied save callback so an interrupted
 * upload can be continued with ditushu_upload.
 */
export async function runUpload({ plan, client, signal, onProgress, save, log }) {
  plan.progress ??= { dictionaries: {}, tables: {} };
  plan.progress.dictionaries ??= {};
  plan.progress.tables ??= {};
  const mode = plan.options?.mode === 'batch' ? 'batch' : 'single';
  const dedupe = plan.options?.dedupe ?? 'exact';
  let remoteCounts = null;
  if (mode === 'batch' && typeof client.getBook === 'function') {
    try {
      const book = await client.getBook(plan.bookId);
      remoteCounts = new Map();
      for (const table of book?.structure?.tables || []) {
        remoteCounts.set(table.id, Number(table.statistics?.document_count) || 0);
      }
    } catch {
      remoteCounts = null;
    }
  }
  const reconcileProgress = (progress, total, tableId) => {
    if (!remoteCounts || !progress || !total) return;
    const actual = remoteCounts.get(tableId) ?? 0;
    if (actual > progress.done) {
      const delta = Math.min(total, actual) - progress.done;
      if (delta > 0) {
        progress.done += delta;
        progress.uploaded += delta;
      }
    }
  };
  const tables = plan.schema.tables;
  const tableMap = new Map(tables.map((table) => [table.id, table]));
  const datasetsById = new Map();
  const sources = plan.sources || {};

  let lastProgressAt = 0;
  const emit = (line, force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressAt < 200) return;
    lastProgressAt = now;
    try {
      onProgress?.(line);
    } catch {
      // A progress renderer must not fail the upload.
    }
  };
  const checkpoint = async () => {
    try {
      await save?.(plan);
    } catch (error) {
      log?.(`保存上传进度失败：${describeError(error)}`);
    }
  };

  const sourceIds = [...new Set(tables.filter((table) => table.sourceId).map((table) => table.sourceId))];
  for (const sourceId of sourceIds) {
    const source = sources[sourceId];
    if (!source) throw new InputError(`发布计划缺少数据源描述：${sourceId}`);
    const raw = await loadSourceDataset(source);
    const dataset = cleanDatasetForPlan(raw, { dedupe });
    const fingerprint = datasetFingerprint(dataset);
    plan.dataHashes ??= {};
    if (plan.dataHashes[sourceId] && plan.dataHashes[sourceId] !== fingerprint) {
      throw new InputError('源数据在创建知识库后发生了变化，当前发布计划不能继续使用。请重新创建知识库并上传，避免写入不一致的数据。');
    }
    if (!plan.dataHashes[sourceId]) plan.dataHashes[sourceId] = fingerprint;
    datasetsById.set(sourceId, dataset);
  }

  for (const table of tables) {
    if (table.dictionary || !table.sourceId) continue;
    const dataset = datasetsById.get(table.sourceId);
    ensureTableProgress(plan, table, dataset.rows.length);
  }

  const dictionaryLabelSets = buildDictionaryLabels(plan, tableMap, datasetsById);
  const dictionaryMaps = new Map();
  const dictionaryTables = tables.filter((table) => table.dictionary);
  for (const table of dictionaryTables) {
    const labels = [...(dictionaryLabelSets.get(table.id) ?? new Set())].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    dictionaryMaps.set(table.id, new Map(labels.map((label) => [label, dictionaryRecordId(table.id, label)])));
    ensureDictionaryProgress(plan, table, labels.length);
    table._labels = labels;
  }

  for (const table of dictionaryTables) {
    checkAbort(signal);
    const labels = table._labels ?? [];
    const progress = ensureDictionaryProgress(plan, table, labels.length);
    reconcileProgress(progress, labels.length, table.id);
    if (progress.total !== labels.length) {
      throw new InputError(`字典表「${table.title}」的记录数与计划不一致，请重新创建发布计划。`);
    }
    if (progress.done >= labels.length) continue;
    progress.failed = 0;
    progress.errors = [];
    progress.errorsTruncated = false;
    const titleField = table.titleField || 'title';
    const dictionaryConcurrency = Math.min(8, Math.max(1, mode === 'batch'
      ? Math.max(8, Number(plan.options?.concurrency) || 1)
      : Number(plan.options?.concurrency) || 1));
    let nextCheckpoint = progress.done + 200;
    while (progress.done < labels.length) {
      checkAbort(signal);
      const start = progress.done;
      const end = Math.min(labels.length, start + dictionaryConcurrency);
      const pending = [];
      for (let index = start; index < end; index += 1) {
        const label = labels[index];
        const id = dictionaryMaps.get(table.id).get(label);
        const doc = { _id: id, [titleField]: label };
        pending.push({
          index,
          promise: uploadOne(client, plan.bookId, table.id, doc, signal)
            .then(() => ({ ok: true }))
            .catch((error) => ({ ok: false, error })),
        });
      }
      const outcomes = await Promise.all(pending.map(async (item) => ({
        index: item.index,
        outcome: await item.promise,
      })));
      let failure = null;
      for (const { index, outcome } of outcomes) {
        if (!outcome.ok) {
          failure = { index, error: outcome.error };
          break;
        }
        progress.uploaded += 1;
        progress.done += 1;
      }
      if (progress.done > start) {
        emit(`准备字典表「${table.title}」 ${progress.done}/${labels.length}`, true);
      }
      if (progress.done >= nextCheckpoint) {
        await checkpoint();
        nextCheckpoint = progress.done + 200;
      }
      if (failure) {
        const { error } = failure;
        if (isAbortError(error) || error instanceof SessionExpiredError) throw error;
        progress.failed += 1;
        const message = describeError(error);
        appendError(progress, { rowNumber: failure.index + 1, message });
        await checkpoint();
        throw new DitushuError(`字典表「${table.title}」写入失败：${message}`, { cause: error, code: 'DITUSHU_DICTIONARY' });
      }
    }
    await checkpoint();
  }

  for (const table of tables) {
    if (table.dictionary || !table.sourceId) continue;
    checkAbort(signal);
    const dataset = datasetsById.get(table.sourceId);
    const total = dataset.rows.length;
    const progress = ensureTableProgress(plan, table, total);
    reconcileProgress(progress, total, table.id);
    if (progress.total !== total) {
      throw new InputError(`表「${table.title}」的记录数与计划不一致，请重新创建发布计划。`);
    }
    if (progress.done > total) {
      throw new InputError(`表「${table.title}」的上传进度超过当前记录数，请重新创建发布计划。`);
    }
    if (progress.done >= total) continue;

    if (mode === 'batch' && !table.idField) {
      const batchSize = Math.min(10_000, Math.max(1, Math.trunc(Number(plan.options?.batchSize) || 1000)));
      let batchFailed = false;
      while (progress.done < total) {
        checkAbort(signal);
        const chunkStart = progress.done;
        const chunkEnd = Math.min(total, chunkStart + batchSize);
        const rows = [];
        for (let rowIndex = chunkStart; rowIndex < chunkEnd; rowIndex += 1) {
          checkAbort(signal);
          rows.push(buildRow({ table, dataset, rowIndex, dictionaryMaps }));
        }
        const valid = rows.filter((row) => row.doc);
        const fatal = rows.filter((row) => row.errors.length > 0);
        const skipped = rows.filter((row) => row.skipped);
        const warnings = rows.reduce((sum, row) => sum + row.warnings.length, 0);
        const cover = chunkStart === 0;
        if (valid.length > 0) {
          const documents = cover
            ? valid.map((row) => row.doc)
            : valid.map((row) => {
              const { _id: _ignoredId, _key: _ignoredKey, ...document } = row.doc;
              return document;
            });
          emit(`批量导入「${table.title}」 ${chunkStart + 1}-${chunkEnd} / ${total} 条（${documents.length} 条有效，${cover ? '覆盖初始化' : '追加'}）…`, true);
          try {
            await client.batchImport(plan.bookId, table.id, documents, cover, { signal });
          } catch (error) {
            if (isAbortError(error) || error instanceof SessionExpiredError) throw error;
            if (error?.status === 401 || error?.status === 403 || error?.status === 404) throw error;
            progress.notes ??= [];
            progress.notes.push(batchImportFallbackNote(error, rows.length));
            emit(`${batchImportFallbackNote(error, rows.length)}`, true);
            batchFailed = true;
            break;
          }
        }
        progress.done = chunkEnd;
        progress.uploaded += valid.length;
        progress.failed += fatal.length;
        progress.skipped += skipped.length;
        progress.warnings += warnings;
        for (const row of fatal) {
          appendError(progress, {
            tableId: table.id,
            tableTitle: table.title,
            rowNumber: row.rowNumber,
            message: row.errors.join('；'),
          });
        }
        for (const row of rows) {
          for (const warning of row.warnings) appendWarning(progress, {
            tableId: table.id,
            tableTitle: table.title,
            rowNumber: row.rowNumber,
            message: warning,
          });
        }
        await checkpoint();
        emit(`批量导入「${table.title}」 ${progress.done}/${total}（成功 ${progress.uploaded}，失败 ${progress.failed}）`, true);
      }
      if (!batchFailed) {
        emit(`批量导入「${table.title}」完成：成功 ${progress.uploaded}，失败 ${progress.failed}`, true);
        await checkpoint();
        continue;
      }
      // Fall through to the single-record path from the failed chunk. The first
      // chunk uses deterministic keys; later chunks are inserts without keys and
      // may need manual duplicate cleanup if a gateway timeout was partial.
    }

    const singleConcurrency = Math.min(8, Math.max(1, Math.trunc(Number(plan.options?.concurrency) || 1)));
    let nextCheckpointAt = progress.done + CHECKPOINT_ROWS;
    while (progress.done < total) {
      checkAbort(signal);
      const batchStart = progress.done;
      const batchEnd = Math.min(total, batchStart + singleConcurrency);
      const pending = [];
      for (let rowIndex = batchStart; rowIndex < batchEnd; rowIndex += 1) {
        const row = buildRow({ table, dataset, rowIndex, dictionaryMaps });
        if (row.errors.length > 0 || row.skipped) {
          pending.push({ row, outcome: { ok: true } });
        } else {
          pending.push({
            row,
            promise: uploadOne(client, plan.bookId, table.id, row.doc, signal)
              .then(() => ({ ok: true }))
              .catch((error) => ({ ok: false, error })),
          });
        }
      }
      const settled = await Promise.all(pending.map(async (item) => ({
        row: item.row,
        outcome: item.promise ? await item.promise : item.outcome,
      })));
      let fatal = null;
      for (const { row, outcome } of settled) {
        if (fatal) break;
        if (!outcome.ok) {
          const error = outcome.error;
          if (isAbortError(error) || error instanceof SessionExpiredError) {
            fatal = error;
            break;
          }
          if (error?.status === 401 || error?.status === 403 || error?.status === 404) {
            fatal = error;
            break;
          }
          for (const warning of row.warnings) appendWarning(progress, {
            tableId: table.id,
            tableTitle: table.title,
            rowNumber: row.rowNumber,
            message: warning,
          });
          progress.warnings += row.warnings.length;
          progress.failed += 1;
          progress.done += 1;
          appendError(progress, {
            tableId: table.id,
            tableTitle: table.title,
            rowNumber: row.rowNumber,
            message: describeError(error),
          });
          continue;
        }
        if (row.errors.length > 0) {
          progress.failed += 1;
          appendError(progress, {
            tableId: table.id,
            tableTitle: table.title,
            rowNumber: row.rowNumber,
            message: row.errors.join('；'),
          });
        } else if (row.skipped) {
          progress.skipped += 1;
        } else {
          progress.uploaded += 1;
        }
        for (const warning of row.warnings) appendWarning(progress, {
          tableId: table.id,
          tableTitle: table.title,
          rowNumber: row.rowNumber,
          message: warning,
        });
        progress.warnings += row.warnings.length;
        progress.done += 1;
      }
      if (progress.done >= nextCheckpointAt) {
        await checkpoint();
        nextCheckpointAt = progress.done + CHECKPOINT_ROWS;
      }
      if (progress.done > batchStart) {
        emit(`上传「${table.title}」 ${progress.done}/${total}（成功 ${progress.uploaded}，失败 ${progress.failed}）`, true);
      }
      if (fatal) {
        await checkpoint();
        throw fatal;
      }
    }
    emit(`「${table.title}」处理完成：成功 ${progress.uploaded}，失败 ${progress.failed}，跳过 ${progress.skipped}`, true);
    await checkpoint();
  }

  await checkpoint();
  return { plan, datasetsById };
}

function snapshotProgress(progress, total, remoteCount, includeUploaded) {
  const plannedDone = Math.max(0, Math.min(total, Math.trunc(Number(progress?.done) || 0)));
  const hasRemote = remoteCount !== null && remoteCount !== undefined && Number.isFinite(Number(remoteCount));
  const serverCount = hasRemote ? Math.max(0, Math.trunc(Number(remoteCount))) : null;
  const reconciledDone = Math.max(plannedDone, Math.min(total, serverCount ?? 0));
  const startRow = includeUploaded ? 0 : reconciledDone;
  return { plannedDone, serverCount, reconciledDone, startRow, pendingRows: Math.max(0, total - startRow) };
}

async function writeAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
    if (!bytesWritten) throw new Error('写入快照文件失败');
    offset += bytesWritten;
  }
}

async function createJsonlWriter(file) {
  const handle = await fs.open(file, 'w');
  const hash = createHash('sha256');
  let bytes = 0;
  let buffer = '';
  let closed = false;
  const flush = async () => {
    if (buffer === '') return;
    const data = Buffer.from(buffer, 'utf8');
    await writeAll(handle, data);
    hash.update(data);
    bytes += data.length;
    buffer = '';
  };
  return {
    async write(value) {
      const line = JSON.stringify(value);
      if (line === undefined) return;
      buffer += `${line}\n`;
      if (Buffer.byteLength(buffer, 'utf8') >= 1_048_576) await flush();
    },
    async close() {
      if (closed) return { bytes, sha256: hash.digest('hex') };
      closed = true;
      await flush();
      await handle.close();
      return { bytes, sha256: hash.digest('hex') };
    },
    async abort() {
      if (closed) return;
      closed = true;
      await handle.close().catch(() => {});
    },
  };
}

async function writeSnapshotJson(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await fs.writeFile(file, text, 'utf8');
  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: createHash('sha256').update(text).digest('hex'),
  };
}

/**
 * Write a self-contained local snapshot of a publish plan: schema, structure,
 * the planned state, and materialized pending upload documents.
 *
 * `remoteCounts` is optional. When supplied, it is used only to advance the
 * snapshot's pending marker up to the number of documents already present on
 * the server; the live plan file is never modified. This lets a snapshot be
 * taken after an interrupted/crashed upload without offering already-written
 * rows again.
 */
export async function writePendingSnapshot({
  plan,
  outputDir,
  includeUploaded = false,
  remoteCounts = null,
}) {
  if (!plan || !plan.schema || !Array.isArray(plan.schema.tables)) {
    throw new InputError('发布计划缺少表结构，无法导出待上传快照。');
  }
  if (typeof outputDir !== 'string' || outputDir.trim() === '') {
    throw new InputError('缺少快照输出目录。');
  }
  const target = path.resolve(outputDir);
  try {
    await fs.stat(target);
    throw new InputError(`快照目录已存在，请换一个尚未使用的目录：${target}`);
  } catch (error) {
    if (error instanceof InputError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tempDir = path.join(
    path.dirname(target),
    `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}`,
  );
  await fs.mkdir(tempDir, { recursive: false });
  const pendingDir = path.join(tempDir, 'pending');
  await fs.mkdir(pendingDir, { recursive: true });

  const tables = plan.schema.tables;
  const tableMap = new Map(tables.map((table) => [table.id, table]));
  const datasetsById = new Map();
  const mode = plan.options?.mode === 'batch' ? 'batch' : 'single';
  const dedupe = plan.options?.dedupe ?? 'exact';
  const warnings = [];
  const fileStats = new Map();

  const remoteReader = (tableId) => {
    if (!remoteCounts) return null;
    if (remoteCounts instanceof Map) return remoteCounts.get(tableId) ?? null;
    return remoteCounts[tableId] ?? null;
  };

  const snapshotPlan = structuredClone(plan);
  snapshotPlan.progress ??= {};
  snapshotPlan.progress.tables ??= {};
  snapshotPlan.progress.dictionaries ??= {};

  const sourceIds = [...new Set(tables.filter((table) => table.sourceId).map((table) => table.sourceId))];
  for (const sourceId of sourceIds) {
    const source = plan.sources?.[sourceId];
    if (!source) throw new InputError(`发布计划缺少数据源描述：${sourceId}`);
    const raw = await loadSourceDataset(source);
    const dataset = cleanDatasetForPlan(raw, { dedupe });
    const fingerprint = datasetFingerprint(dataset);
    if (plan.dataHashes?.[sourceId] && plan.dataHashes[sourceId] !== fingerprint) {
      throw new InputError('源数据在创建知识库后发生了变化，不能用当前发布计划生成待上传快照。');
    }
    datasetsById.set(sourceId, dataset);
  }

  const dictionaryLabelSets = buildDictionaryLabels(plan, tableMap, datasetsById);
  const dictionaryMaps = new Map();
  const dictionaryLabels = new Map();
  for (const table of tables.filter((item) => item.dictionary)) {
    const labels = [...(dictionaryLabelSets.get(table.id) ?? new Set())]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    dictionaryMaps.set(table.id, new Map(labels.map((label) => [label, dictionaryRecordId(table.id, label)])));
    dictionaryLabels.set(table.id, labels);
  }

  try {
    const manifestTables = [];
    let pendingRows = 0;
    let pendingDocuments = 0;
    let pendingDictionaries = 0;
    let invalidRows = 0;
    let skippedRows = 0;
    let warningRows = 0;

    const applyReconciledProgress = (kind, table, total, counts) => {
      const progressRoot = kind === 'dictionary'
        ? snapshotPlan.progress.dictionaries
        : snapshotPlan.progress.tables;
      const existing = progressRoot[table.id];
      const entry = existing ?? (kind === 'dictionary'
        ? {
            done: 0, total, uploaded: 0, failed: 0,
            errors: [], errorsTruncated: false,
          }
        : {
            done: 0, total, uploaded: 0, failed: 0, skipped: 0, warnings: 0,
            errors: [], warningSamples: [], errorsTruncated: false, warningSamplesTruncated: false,
            notes: [],
          });
      const delta = Math.max(0, counts.reconciledDone - counts.plannedDone);
      entry.total = total;
      entry.done = counts.reconciledDone;
      if (delta > 0) entry.uploaded = Math.max(0, Number(entry.uploaded) || 0) + delta;
      progressRoot[table.id] = entry;
    };

    for (const table of tables) {
      if (table.dictionary) {
        const labels = dictionaryLabels.get(table.id) || [];
        const total = labels.length;
        const counts = snapshotProgress(
          plan.progress?.dictionaries?.[table.id],
          total,
          remoteReader(table.id),
          includeUploaded,
        );
        if (counts.serverCount !== null && counts.serverCount > total) {
          warnings.push(`字典表「${table.title}」服务端有 ${counts.serverCount} 条，超过计划总数 ${total} 条。`);
        }
        if (counts.serverCount !== null && counts.serverCount < counts.plannedDone) {
          warnings.push(`字典表「${table.title}」服务端记录数 ${counts.serverCount} 少于本地计划进度 ${counts.plannedDone}。`);
        }
        applyReconciledProgress('dictionary', table, total, counts);
        pendingDictionaries += counts.pendingRows;
        const metadata = {
          id: table.id,
          title: table.title,
          dictionary: true,
          total,
          plannedDone: counts.plannedDone,
          serverCount: counts.serverCount,
          reconciledDone: counts.reconciledDone,
          startRow: counts.startRow,
          pendingRows: counts.pendingRows,
          documentShape: 'dictionary',
          file: null,
          issuesFile: null,
        };
        if (counts.pendingRows === 0) {
          manifestTables.push(metadata);
          continue;
        }
        const fileName = `pending/${table.id}.jsonl`;
        const writer = await createJsonlWriter(path.join(tempDir, 'pending', `${table.id}.jsonl`));
        const titleField = table.titleField || 'title';
        try {
          for (let index = counts.startRow; index < total; index += 1) {
            const label = labels[index];
            await writer.write({
              _id: dictionaryRecordId(table.id, label),
              [titleField]: label,
            });
            pendingDocuments += 1;
          }
        } catch (error) {
          await writer.abort();
          throw error;
        }
        const stats = await writer.close();
        fileStats.set(fileName, stats);
        metadata.file = fileName;
        metadata.bytes = stats.bytes;
        metadata.sha256 = stats.sha256;
        manifestTables.push(metadata);
        continue;
      }

      const dataset = datasetsById.get(table.sourceId);
      if (!dataset) throw new InputError(`表「${table.title}」缺少对应的数据源。`);
      const total = dataset.rows.length;
      const counts = snapshotProgress(
        plan.progress?.tables?.[table.id],
        total,
        remoteReader(table.id),
        includeUploaded,
      );
      if (counts.serverCount !== null && counts.serverCount > total) {
        warnings.push(`表「${table.title}」服务端有 ${counts.serverCount} 条，超过计划总数 ${total} 条。`);
      }
      if (counts.serverCount !== null && counts.serverCount < counts.plannedDone) {
        warnings.push(`表「${table.title}」服务端记录数 ${counts.serverCount} 少于本地计划进度 ${counts.plannedDone}。`);
      }
      applyReconciledProgress('table', table, total, counts);
      pendingRows += counts.pendingRows;

      const batchAppend = mode === 'batch' && !table.idField;
      const metadata = {
        id: table.id,
        title: table.title,
        dictionary: false,
        total,
        plannedDone: counts.plannedDone,
        serverCount: counts.serverCount,
        reconciledDone: counts.reconciledDone,
        startRow: counts.startRow,
        pendingRows: counts.pendingRows,
        documentShape: batchAppend ? 'batch-append' : 'single-with-id',
        file: null,
        issuesFile: null,
        validDocuments: 0,
        invalidRows: 0,
        skippedRows: 0,
        warningRows: 0,
      };
      if (counts.pendingRows === 0) {
        manifestTables.push(metadata);
        continue;
      }

      const fileName = `pending/${table.id}.jsonl`;
      const issuesName = `pending/${table.id}.issues.jsonl`;
      let writer = null;
      let issueWriter = null;
      try {
        for (let rowIndex = counts.startRow; rowIndex < total; rowIndex += 1) {
          const built = buildRow({ table, dataset, rowIndex, dictionaryMaps });
          const issues = [];
          if (built.errors.length > 0 || built.skipped) {
            issues.push(...built.errors);
            if (built.skipped) issues.push('该行没有可上传的有效字段');
          }
          if (built.warnings.length > 0) {
            metadata.warningRows += 1;
            warningRows += 1;
            issues.push(...built.warnings.map((item) => `数据警告：${item}`));
          }
          if (issues.length > 0) {
            issueWriter ??= await createJsonlWriter(path.join(tempDir, 'pending', `${table.id}.issues.jsonl`));
            await issueWriter.write({
              rowIndex,
              rowNumber: built.rowNumber,
              skipped: Boolean(built.skipped),
              documentIncluded: Boolean(built.doc),
              errors: built.errors,
              warnings: built.warnings,
              messages: issues,
              sourceRow: dataset.rows[rowIndex],
            });
          }
          if (!built.doc) {
            if (built.skipped) {
              metadata.skippedRows += 1;
              skippedRows += 1;
            } else {
              metadata.invalidRows += 1;
              invalidRows += 1;
            }
            continue;
          }
          let document = built.doc;
          if (batchAppend) {
            const { _id: _ignoredId, _key: _ignoredKey, ...appendDocument } = document;
            document = appendDocument;
          }
          writer ??= await createJsonlWriter(path.join(tempDir, 'pending', `${table.id}.jsonl`));
          await writer.write(document);
          metadata.validDocuments += 1;
          pendingDocuments += 1;
        }
      } catch (error) {
        await writer?.abort();
        await issueWriter?.abort();
        throw error;
      }
      if (writer) {
        const stats = await writer.close();
        fileStats.set(fileName, stats);
        metadata.file = fileName;
        metadata.bytes = stats.bytes;
        metadata.sha256 = stats.sha256;
      }
      if (issueWriter) {
        const stats = await issueWriter.close();
        fileStats.set(issuesName, stats);
        metadata.issuesFile = issuesName;
        metadata.issuesBytes = stats.bytes;
        metadata.issuesSha256 = stats.sha256;
      }
      manifestTables.push(metadata);
    }

    const exportedAt = new Date().toISOString();
    snapshotPlan.updatedAt = exportedAt;
    snapshotPlan.snapshot = {
      exportedAt,
      includeUploaded: Boolean(includeUploaded),
      remoteReconciled: Boolean(remoteCounts),
    };

    const schemaFile = 'schema.json';
    const structureFile = 'structure.json';
    const planFile = 'plan.json';
    fileStats.set(schemaFile, await writeSnapshotJson(path.join(tempDir, schemaFile), plan.schema));
    fileStats.set(structureFile, await writeSnapshotJson(path.join(tempDir, structureFile), plan.structure ?? null));
    fileStats.set(planFile, await writeSnapshotJson(path.join(tempDir, planFile), snapshotPlan));

    const manifest = {
      format: 'ditushu-pending-snapshot',
      version: 1,
      exportedAt,
      book: {
        id: plan.bookId,
        title: plan.title,
        summary: plan.summary ?? '',
        description: plan.description ?? '',
        baseUrl: plan.baseUrl,
        siteUrl: plan.siteUrl,
        userId: plan.userId,
        license: plan.license ?? '',
        tags: Array.isArray(plan.tags) ? plan.tags : [],
      },
      options: plan.options ?? {},
      includeUploaded: Boolean(includeUploaded),
      remoteReconciled: Boolean(remoteCounts),
      warnings,
      totals: {
        tables: tables.length,
        mainTables: tables.filter((table) => !table.dictionary).length,
        dictionaryTables: tables.filter((table) => table.dictionary).length,
        pendingMainRows: pendingRows,
        pendingDictionaryRows: pendingDictionaries,
        pendingAllRows: pendingRows + pendingDictionaries,
        pendingDocuments,
        invalidRows,
        skippedRows,
        warningRows,
      },
      tables: manifestTables,
      files: {
        schema: schemaFile,
        structure: structureFile,
        plan: planFile,
        pendingDirectory: 'pending',
        ...Object.fromEntries([...fileStats.entries()].map(([name, stats]) => [name, stats])),
      },
    };
    const manifestPath = path.join(tempDir, 'manifest.json');
    await writeSnapshotJson(manifestPath, manifest);

    const readme = [
      '# 地图书待上传数据快照',
      '',
      `导出时间：${exportedAt}`,
      `知识库：${plan.title}（ID ${plan.bookId}）`,
      `数据源站点：${plan.baseUrl || ''}`,
      `上传方式：${mode === 'batch' ? 'batch（批量导入）' : 'single（逐条上传）'}`,
      `去重方式：${dedupe === 'exact' ? 'exact' : 'none'}`,
      '',
      remoteCounts
        ? '本快照已读取服务器表记录数，并按服务端已存在的记录数推算待上传起始行。manifest.json 同时保留本地计划进度与服务端计数。'
        : '本快照未读取服务器表记录数，待上传起始行来自本地发布计划进度。若服务端已有更多记录，请先核对。',
      '',
      '## 文件',
      '',
      '- manifest.json：快照元数据、每张表的起止行、计数、文件校验值。',
      '- schema.json：计划使用的完整字段与表结构。',
      '- structure.json：计划的平台结构（地图、边等如存在也会包含）。',
      '- plan.json：按服务端计数校正过的计划副本；不包含登录 cookie。',
      '- pending/<tableId>.jsonl：待上传的有效文档，每行一个 JSON 对象。',
      '- pending/<tableId>.issues.jsonl：无法转换、被跳过或有数据警告的源行及原因。',
      '',
      '## 使用注意',
      '',
      '- 批量追加模式下，主表 JSONL 按追加请求形状输出，不包含 `_id`；单条模式、带 idField 的表和字典表保留 `_id`。',
      '- 当前仅保存已经存在于本地的发布计划；若本地计划被删除，不能仅凭本快照调用 ditushu_upload 续传。',
      '- 快照是数据备份，不是服务器版本，也不会自动公开知识库。',
      '',
    ].join('\n');
    const readmePath = path.join(tempDir, 'README.md');
    await fs.writeFile(readmePath, readme, 'utf8');

    await fs.rename(tempDir, target);
    return {
      format: 'ditushu-pending-snapshot',
      version: 1,
      outputDir: target,
      manifestPath: path.join(target, 'manifest.json'),
      readmePath: path.join(target, 'README.md'),
      manifest,
    };
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export function planSummary(plan) {
  const tables = plan.schema.tables.filter((table) => !table.dictionary && table.sourceId);
  const dictionaries = plan.schema.tables.filter((table) => table.dictionary);
  const items = [];
  for (const table of tables) {
    const progress = plan.progress?.tables?.[table.id] ?? {};
    items.push({
      id: table.id,
      title: table.title,
      total: progress.total ?? 0,
      uploaded: progress.uploaded ?? 0,
      failed: progress.failed ?? 0,
      skipped: progress.skipped ?? 0,
      warnings: progress.warnings ?? 0,
      pending: Math.max(0, (progress.total ?? 0) - (progress.done ?? 0)),
      errors: progress.errors ?? [],
      warningSamples: progress.warningSamples ?? [],
      notes: (progress.notes ?? []).map(cleanNote),
      errorsTruncated: progress.errorsTruncated === true,
      warningsTruncated: progress.warningSamplesTruncated === true,
    });
  }
  const dictionaryItems = dictionaries.map((table) => {
    const progress = plan.progress?.dictionaries?.[table.id] ?? {};
    return {
      id: table.id,
      title: table.title,
      total: progress.total ?? 0,
      uploaded: progress.uploaded ?? 0,
      failed: progress.failed ?? 0,
      errors: progress.errors ?? [],
      errorsTruncated: progress.errorsTruncated === true,
    };
  });
  return {
    tables: items,
    dictionaries: dictionaryItems,
    totals: {
      records: items.reduce((sum, item) => sum + item.total, 0),
      uploaded: items.reduce((sum, item) => sum + item.uploaded, 0),
      failed: items.reduce((sum, item) => sum + item.failed, 0),
      skipped: items.reduce((sum, item) => sum + item.skipped, 0),
      warnings: items.reduce((sum, item) => sum + item.warnings, 0),
      pending: items.reduce((sum, item) => sum + item.pending, 0),
      dictionaryRecords: dictionaryItems.reduce((sum, item) => sum + item.total, 0),
      dictionaryUploaded: dictionaryItems.reduce((sum, item) => sum + item.uploaded, 0),
      dictionaryFailed: dictionaryItems.reduce((sum, item) => sum + item.failed, 0),
    },
  };
}
