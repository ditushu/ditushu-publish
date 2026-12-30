import {
  cleanDatasetForPlan,
  describeSource,
  loadDataFile,
  loadSourceDataset,
} from './data.js';
import { suggestSchema } from './infer.js';
import { finalizeSchema } from './schema.js';
import { datasetFingerprint } from './upload.js';
import { loadPlan, savePlan } from './plan.js';
import {
  LIMITS,
  normalizeSummary,
  textToHtml,
  truncateText,
  uniqueId,
} from './util.js';
import { InputError } from './errors.js';

function normalizeTags(value) {
  if (!Array.isArray(value)) return null;
  return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))].slice(0, 20);
}

export async function prepareAppendPlan({ args, client, session, settings, workspace }) {
  const bookId = String(args.bookId ?? '').trim();
  if (!bookId) throw new InputError('bookId 不能为空。');
  const plan = await loadPlan(settings, bookId);
  if (!plan) throw new InputError(`没有找到知识库 ${bookId} 的发布计划。只有由插件创建并保存计划的知识库才能追加数据。`);
  if (plan.userId !== undefined && Number(plan.userId) !== Number(session.user.id)) {
    throw new InputError('当前登录账号与该知识库的创建账号不一致，不能追加数据。');
  }
  const dataFiles = Array.isArray(args.dataFiles) ? args.dataFiles : [];
  if (dataFiles.length === 0) throw new InputError('dataFiles 至少需要一个新数据文件。');
  const dedupe = plan.options?.dedupe === 'none' ? 'none' : 'exact';

  const existingDatasets = [];
  const existingSources = {};
  const existingHashes = {};
  for (const [sourceId, source] of Object.entries(plan.sources || {})) {
    const raw = await loadSourceDataset(source);
    const cleaned = cleanDatasetForPlan(raw, { dedupe });
    const hash = datasetFingerprint(cleaned);
    if (plan.dataHashes?.[sourceId] && plan.dataHashes[sourceId] !== hash) {
      throw new InputError(`已有数据源「${sourceId}」在创建知识库后发生变化，不能追加新表。`);
    }
    existingDatasets.push(cleaned);
    existingSources[sourceId] = source;
    existingHashes[sourceId] = hash;
  }

  const newDatasets = [];
  const newSources = {};
  const newHashes = {};
  const transformations = { ...(plan.transformations || {}) };
  for (const file of dataFiles) {
    const loaded = await loadDataFile(file);
    for (const raw of loaded) {
      const cleaned = cleanDatasetForPlan(raw, { dedupe });
      newDatasets.push(cleaned);
      newSources[cleaned.id] = describeSource(cleaned.source);
      newHashes[cleaned.id] = datasetFingerprint(cleaned);
      transformations[cleaned.id] = {
        title: cleaned.displayTitle || cleaned.title,
        rowsBefore: raw.rows.length,
        rowsAfter: cleaned.rows.length,
        duplicatesRemoved: Math.max(0, raw.rows.length - cleaned.rows.length),
        emptyRowsRemoved: cleaned.emptyRowsRemoved ?? 0,
        emptyColumnsRemoved: cleaned.emptyColumnsRemoved ?? 0,
      };
    }
  }
  if (newDatasets.length === 0) throw new InputError('没有从新数据文件中读取到任何可追加的数据表。');

  const newSchema = args.schema ? args.schema : suggestSchema(newDatasets);
  if (!Array.isArray(newSchema.tables) || newSchema.tables.length === 0) {
    throw new InputError('新数据没有生成任何可追加的表。');
  }

  const usedIds = new Set((plan.schema.tables || []).map((table) => table.id));
  const renamed = new Map();
  for (const table of newSchema.tables) {
    const original = table.id;
    let id = original;
    if (usedIds.has(id)) id = uniqueId(id, usedIds, LIMITS.tableId, 'table');
    usedIds.add(id);
    table.id = id;
    if (id !== original) renamed.set(original, id);
  }
  if (renamed.size > 0) {
    for (const table of newSchema.tables) {
      for (const field of table.fields || []) {
        if (field.table && renamed.has(field.table)) field.table = renamed.get(field.table);
      }
    }
  }

  const combinedSchema = {
    tables: [...(plan.schema.tables || []), ...newSchema.tables],
  };
  const datasets = [...existingDatasets, ...newDatasets];
  const title = typeof args.title === 'string' && args.title.trim() ? truncateText(args.title.trim(), LIMITS.bookTitle) : plan.title;
  const summary = args.summary ? normalizeSummary(args.summary, LIMITS.bookSummary) : plan.summary;
  const description = args.description ? textToHtml(args.description) : plan.description;
  const tags = normalizeTags(args.tags) ?? plan.tags ?? [];
  const mapTitle = typeof args.mapTitle === 'string' && args.mapTitle.trim()
    ? args.mapTitle.trim()
    : (plan.structure?.maps?.[0]?.title || `${title}地图`);
  const finalized = finalizeSchema(combinedSchema, datasets, {
    mapTitle,
    bookTitle: title,
  });

  const usedSourceIds = [...new Set(finalized.schema.tables.filter((table) => table.sourceId).map((table) => table.sourceId))];
  const sources = {};
  const dataHashes = {};
  for (const sourceId of usedSourceIds) {
    if (existingSources[sourceId]) {
      sources[sourceId] = existingSources[sourceId];
      dataHashes[sourceId] = existingHashes[sourceId];
    } else if (newSources[sourceId]) {
      sources[sourceId] = newSources[sourceId];
      dataHashes[sourceId] = newHashes[sourceId];
    } else {
      throw new InputError(`追加后缺少数据源描述：${sourceId}`);
    }
  }
  const newTableIds = new Set(newSchema.tables.map((table) => table.id));
  const addedTables = finalized.schema.tables.filter((table) => newTableIds.has(table.id)).map((table) => ({
    id: table.id,
    title: table.title,
    rows: table.sourceId ? datasets.find((dataset) => dataset.id === table.sourceId)?.rows.length ?? 0 : 0,
  }));
  const updated = {
    ...plan,
    title,
    summary,
    description: truncateText(description, LIMITS.description),
    tags,
    schema: finalized.schema,
    structure: finalized.structure,
    sources,
    dataHashes,
    transformations,
    options: {
      ...plan.options,
      dedupe,
      mode: args.mode ? (args.mode === 'batch' ? 'batch' : 'single') : (plan.options?.mode || 'single'),
      concurrency: args.concurrency === undefined ? (plan.options?.concurrency || 1) : Math.min(8, Math.max(1, Math.trunc(Number(args.concurrency) || 1))),
      batchSize: args.batchSize === undefined ? (plan.options?.batchSize || 1000) : Math.min(10_000, Math.max(1, Math.trunc(Number(args.batchSize) || 1000))),
    },
    schemaNotes: [...(plan.schemaNotes || []), ...(finalized.notes || [])],
    schemaWarnings: [...(plan.schemaWarnings || []), ...(finalized.warnings || [])],
    inputs: {
      ...(plan.inputs || {}),
      dataFiles: [...(plan.inputs?.dataFiles || []), ...dataFiles],
    },
    updatedAt: new Date().toISOString(),
  };

  const bookUpdate = {
    title: updated.title,
    summary: updated.summary,
    description: updated.description,
  };
  if (tags.length > 0) bookUpdate.tags = tags;
  try {
    await client.updateBook(bookId, bookUpdate);
    await client.updateStructure(bookId, updated.structure);
  } catch (error) {
    throw new InputError(`知识库 ${bookId} 追加数据时更新介绍或表结构失败：${error.message}`);
  }
  const saved = await savePlan(settings, updated);
  return {
    plan: saved,
    client,
    session,
    workspace,
    addedTables,
    addedFiles: dataFiles,
  };
}
