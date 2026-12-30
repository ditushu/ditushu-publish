import crypto from 'node:crypto';
import { createSqliteSelection } from './selection.js';
import { cleanDatasetForPlan, describeSource, loadDataFile } from './data.js';
import { suggestSchema } from './infer.js';
import { finalizeSchema } from './schema.js';
import { datasetFingerprint } from './upload.js';
import { savePlan } from './plan.js';
import {
  LIMITS,
  normalizeSummary,
  nowStamp,
  slugify,
  textToHtml,
  truncateText,
  uniqueId,
  uniqueTitle,
} from './util.js';
import { InputError } from './errors.js';

const FIELD_TYPES = new Set(['string', 'int', 'float', 'boolean', 'foreign', 'm2m', 'point', 'linestring', 'polygon', 'geojson', 'mark', 'image', 'video', 'document', 'map', 'file', 'date', 'year', 'text', 'color', 'url']);

function normalizeTableSpec(value) {
  if (!value || typeof value !== 'object') throw new InputError('books[].tables 中的表配置必须是对象。');
  const name = String(value.name ?? value.table ?? '').trim();
  if (!name) throw new InputError('每张表都必须提供 name 或 table（SQLite 表名）。');
  const fields = Array.isArray(value.fields) ? [...new Set(value.fields.map((item) => String(item).trim()).filter(Boolean))] : null;
  return {
    name,
    fields,
    limitRows: value.limitRows,
    idField: value.idField ? String(value.idField) : null,
  };
}

function normalizeBooks(rawBooks) {
  if (!Array.isArray(rawBooks) || rawBooks.length === 0) throw new InputError('books 至少要包含一个知识库配置。');
  const usedKeys = new Set();
  return rawBooks.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new InputError('books 中的知识库配置必须是对象。');
    const key = String(raw.key ?? `book${index + 1}`).trim();
    if (!key) throw new InputError('知识库 key 不能为空。');
    if (usedKeys.has(key)) throw new InputError(`知识库 key 重复：${key}`);
    usedKeys.add(key);
    if (!Array.isArray(raw.tables) || raw.tables.length === 0) throw new InputError(`知识库「${key}」至少需要一张表。`);
    const tables = raw.tables.map(normalizeTableSpec);
    const names = new Set();
    for (const table of tables) {
      if (names.has(table.name)) throw new InputError(`知识库「${key}」中的表「${table.name}」重复。`);
      names.add(table.name);
    }
    const title = String(raw.title ?? key).trim();
    return {
      key,
      title: truncateText(title || key, LIMITS.bookTitle),
      summary: raw.summary ? truncateText(String(raw.summary), LIMITS.bookSummary) : '',
      description: raw.description ? String(raw.description) : '',
      license: raw.license ? String(raw.license) : '',
      tags: Array.isArray(raw.tags) ? raw.tags.map(String).map((item) => item.trim()).filter(Boolean).slice(0, 20) : [],
      mapTitle: raw.mapTitle ? String(raw.mapTitle) : '',
      tables,
    };
  });
}

function normalizeRelations(rawRelations) {
  if (rawRelations === undefined || rawRelations === null) return [];
  if (!Array.isArray(rawRelations)) throw new InputError('relations 必须是数组。');
  return rawRelations.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new InputError(`relations[${index}] 必须是对象。`);
    const fromBook = String(raw.fromBook ?? '').trim();
    const toBook = String(raw.toBook ?? '').trim();
    const fromTable = String(raw.fromTable ?? '').trim();
    const toTable = String(raw.toTable ?? '').trim();
    const fromColumn = String(raw.fromColumn ?? '').trim();
    const toColumn = String(raw.toColumn ?? '').trim();
    if (!fromBook || !toBook || !fromTable || !toTable || !fromColumn || !toColumn) {
      throw new InputError(`relations[${index}] 需要 fromBook、fromTable、fromColumn、toBook、toTable、toColumn。`);
    }
    return { fromBook, toBook, fromTable, toTable, fromColumn, toColumn };
  });
}

function fieldForColumn(table, column, prefer = false) {
  const fields = table.fields.filter((field) => field.sourceColumn === column);
  if (prefer) return fields.find((field) => field.id === table.titleField) || fields[0];
  return fields.find((field) => field.id !== table.titleField) || fields[0];
}

function ensureFieldForColumn(table, dataset, column) {
  if (fieldForColumn(table, column)) return;
  if (!dataset.headers.includes(column)) throw new InputError(`表「${table.title}」的数据中没有列「${column}」。`);
  const usedIds = new Set(table.fields.map((field) => field.id));
  const usedTitles = new Set(table.fields.map((field) => field.title));
  const id = uniqueId(slugify(column, { maxLength: LIMITS.fieldId, prefix: 'field' }), usedIds, LIMITS.fieldId, 'field');
  const title = uniqueTitle(column, usedTitles, LIMITS.fieldTitle);
  table.fields.push({ id, title, type: 'string', widget: 'input', sourceColumn: column });
}

function patchRelationField(sourceTable, targetTable, relation) {
  const sourceDataset = relation.source.dataset;
  const targetDataset = relation.target.dataset;
  if (!sourceDataset.headers.includes(relation.fromColumn)) {
    throw new InputError(`跨库关联源表的列不存在：${relation.fromTable}.${relation.fromColumn}`);
  }
  if (!targetDataset.headers.includes(relation.toColumn)) {
    throw new InputError(`跨库关联目标表的列不存在：${relation.toTable}.${relation.toColumn}`);
  }
  ensureFieldForColumn(targetTable, targetDataset, relation.toColumn);
  if (targetTable.idField && targetTable.idField !== relation.toColumn) {
    throw new InputError(`目标表「${targetTable.title}」已经指定键字段「${targetTable.idField}」，与关联列「${relation.toColumn}」不一致。`);
  }
  targetTable.idField = relation.toColumn;
  const usedIds = new Set(sourceTable.fields.map((field) => field.id));
  const usedTitles = new Set(sourceTable.fields.map((field) => field.title));
  const sourceField = fieldForColumn(sourceTable, relation.fromColumn)
    || { title: relation.fromColumn };
  const id = uniqueId(slugify(`${relation.fromColumn}_ref`, { maxLength: LIMITS.fieldId, prefix: 'ref' }), usedIds, LIMITS.fieldId, 'ref');
  const title = uniqueTitle(`${sourceField?.title || relation.fromColumn}关联`, usedTitles, LIMITS.fieldTitle);
  sourceTable.fields.push({
    id,
    title,
    type: 'foreign',
    widget: 'select',
    table: targetTable.id,
    book: relation.toBookId || relation.toBook,
    sourceColumn: relation.fromColumn,
  });
}

function planForBook({ book, createdId, schemaNotes, schemaWarnings, structure, schemaTables, sources, dataHashes, transformations, options, session, workspace, groupId, dependencies }) {
  const usedSourceIds = [...new Set(schemaTables.filter((table) => table.sourceId).map((table) => table.sourceId))];
  const selectedSources = {};
  const selectedHashes = {};
  for (const sourceId of usedSourceIds) {
    if (sources[sourceId]) selectedSources[sourceId] = sources[sourceId];
    if (dataHashes[sourceId]) selectedHashes[sourceId] = dataHashes[sourceId];
  }
  const title = book.title;
  const summary = normalizeSummary(book.summary || title, LIMITS.bookSummary);
  const descriptionHtml = truncateText(book.description ? textToHtml(book.description) : `<p>${summary}</p>`, LIMITS.description);
  return {
    version: 1,
    bookId: createdId,
    title,
    summary,
    description: descriptionHtml,
    license: book.license || '',
    tags: book.tags,
    userId: session.user.id,
    workspace,
    baseUrl: session.baseUrl,
    siteUrl: session.siteUrl,
    schema: { tables: schemaTables },
    structure,
    sources: selectedSources,
    dataHashes: selectedHashes,
    transformations,
    options,
    progress: { dictionaries: {}, tables: {} },
    schemaNotes,
    schemaWarnings,
    inputs: {
      dataFiles: [],
      descriptionFile: null,
      extractedDescription: false,
      license: book.license || '',
      tags: book.tags,
    },
    multiBook: {
      groupId,
      bookKey: book.key,
      dependsOn: dependencies,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export async function prepareMultiBooks({ args, client, settings, workspace, session }) {
  const books = normalizeBooks(args.books);
  const relations = normalizeRelations(args.relations);
  const dataFiles = Array.isArray(args.dataFiles) ? args.dataFiles : [];
  if (dataFiles.length === 0) throw new InputError('dataFiles 至少需要一个 SQLite 文件或包含 SQLite 的 ZIP。');
  if (relations.length === 0) throw new InputError('多知识库发布至少需要一条关系（relations）。如果不需要跨库关联，请使用 ditushu_publish_selection 逐库发布。');
  const bookByKey = new Map(books.map((book) => [book.key, book]));
  const bookTable = new Map();
  const datasetsByBook = new Map(books.map((book) => [book.key, []]));
  const loadedByBookTable = new Map();
  const dedupe = args.dedupe === 'none' ? 'none' : 'exact';

  for (const book of books) {
    for (const tableSpec of book.tables) {
      const selection = await createSqliteSelection({
        dataFiles,
        tables: [tableSpec.name],
        limitRows: tableSpec.limitRows,
        settings,
      });
      const raw = (await loadDataFile(selection.dataFiles[0]))[0];
      if (!raw) throw new InputError(`没有读取到表「${tableSpec.name}」的数据。`);
      const cleaned = cleanDatasetForPlan(raw, { dedupe });
      const entry = {
        bookKey: book.key,
        tableName: tableSpec.name,
        spec: tableSpec,
        raw,
        dataset: cleaned,
        selection,
      };
      datasetsByBook.get(book.key).push(cleaned);
      loadedByBookTable.set(`${book.key}:${tableSpec.name}`, entry);
      bookTable.set(`${book.key}:${tableSpec.name}`, { book, tableSpec, entry });
    }
  }

  const schemasByBook = new Map();
  for (const book of books) {
    const datasets = datasetsByBook.get(book.key);
    const suggested = suggestSchema(datasets, { dictionaries: false });
    schemasByBook.set(book.key, { book, datasets, suggested, relations: [] });
  }

  const relationRecords = [];
  for (const relation of relations) {
    const sourceRow = bookTable.get(`${relation.fromBook}:${relation.fromTable}`);
    const targetRow = bookTable.get(`${relation.toBook}:${relation.toTable}`);
    if (!sourceRow) throw new InputError(`跨库关联的源表不在 books 中：${relation.fromBook}.${relation.fromTable}`);
    if (!targetRow) throw new InputError(`跨库关联的目标表不在 books 中：${relation.toBook}.${relation.toTable}`);
    relationRecords.push({ ...relation, source: sourceRow.entry, target: targetRow.entry, toBookId: null });
  }

  for (const book of books) {
    const state = schemasByBook.get(book.key);
    const requiredByDataset = new Map();
    const requireColumn = (entry, column) => {
      if (!requiredByDataset.has(entry.dataset.id)) requiredByDataset.set(entry.dataset.id, new Set());
      requiredByDataset.get(entry.dataset.id).add(column);
    };
    for (const tableSpec of book.tables) {
      const entry = loadedByBookTable.get(`${book.key}:${tableSpec.name}`);
      if (tableSpec.idField) requireColumn(entry, tableSpec.idField);
      if (tableSpec.fields) {
        for (const column of tableSpec.fields) {
          if (!entry.dataset.headers.includes(column)) {
            throw new InputError(`表「${tableSpec.name}」中选择的字段「${column}」不存在。`);
          }
        }
      }
    }
    for (const relation of relationRecords) {
      if (relation.target.bookKey === book.key) requireColumn(relation.target, relation.toColumn);
    }

    for (const table of state.suggested.tables) {
      const entry = [...loadedByBookTable.values()].find((item) => item.bookKey === book.key && item.dataset.id === table.sourceId);
      if (!entry) throw new InputError(`表「${table.title}」找不到对应的数据源。`);
      const required = requiredByDataset.get(entry.dataset.id) || new Set();
      if (entry.spec.fields) {
        const selected = new Set([...entry.spec.fields, ...required]);
        table.fields = table.fields.filter((field) => field.id === table.titleField || field.generated || (field.sourceColumn && selected.has(field.sourceColumn)));
        for (const column of selected) {
          if (table.fields.some((field) => field.sourceColumn === column)) continue;
          const field = entry.suggestedField?.(column);
          if (field) table.fields.push(field);
        }
      }
      table.idField = entry.spec.idField || table.idField || null;
    }
  }

  for (const relation of relationRecords) {
    const sourceBook = schemasByBook.get(relation.source.bookKey);
    const targetBook = schemasByBook.get(relation.toBook);
    if (!sourceBook) throw new InputError(`跨库关联源知识库不存在：${relation.source.bookKey}（现有：${[...schemasByBook.keys()].join('、')}）`);
    if (!targetBook) throw new InputError(`跨库关联目标知识库不存在：${relation.toBook}`);
    const sourceTable = sourceBook.suggested.tables.find((table) => table.sourceId === relation.source.dataset.id);
    const targetTable = targetBook.suggested.tables.find((table) => table.sourceId === relation.target.dataset.id);
    if (!sourceTable || !targetTable) throw new InputError(`跨库关联表「${relation.fromTable}」或「${relation.toTable}」未生成表结构。`);
    patchRelationField(sourceTable, targetTable, {
      ...relation,
      source: relation.source,
      target: relation.target,
    });
  }

  const createdBooks = [];
  try {
    for (const book of books) {
      const created = await client.createBook(book.title);
      if (!created?.id) throw new InputError(`地图书没有返回知识库「${book.title}」的 ID。`);
      createdBooks.push({ book, id: created.id });
    }
  } catch (error) {
    throw new InputError(`创建多知识库失败：${error.message}${createdBooks.length > 0 ? `（已创建：${createdBooks.map((item) => `${item.book.key}=${item.id}`).join('、')}）` : ''}`);
  }
  const idByKey = new Map(createdBooks.map((item) => [item.book.key, item.id]));
  for (const relation of relationRecords) relation.toBookId = idByKey.get(relation.toBook);

  const groupId = `multi-${nowStamp()}-${crypto.randomBytes(3).toString('hex')}`;
  const plans = [];
  for (const created of createdBooks) {
    const state = schemasByBook.get(created.book.key);
    const schema = state.suggested;
    // Replace book key placeholders with actual target book ids.
    for (const table of schema.tables) {
      for (const field of table.fields) {
        if (field.book !== undefined && idByKey.has(field.book)) field.book = idByKey.get(field.book);
        else if (field.book !== undefined && field.book === created.book.key) field.book = created.id;
      }
    }
    const finalized = finalizeSchema(schema, state.datasets, {
      allowCrossBook: true,
      allowDataTargets: true,
      bookTitle: created.book.title,
      mapTitle: created.book.mapTitle || '',
    });
    const usedSourceIds = [...new Set(finalized.schema.tables.filter((table) => table.sourceId).map((table) => table.sourceId))];
    const sources = {};
    const dataHashes = {};
    const transformations = {};
    for (const sourceId of usedSourceIds) {
      const entry = [...loadedByBookTable.values()].find((item) => item.bookKey === created.book.key && item.dataset.id === sourceId);
      if (!entry) throw new InputError(`知识库「${created.book.title}」的数据源「${sourceId}」不存在。`);
      sources[sourceId] = describeSource(entry.dataset.source);
      dataHashes[sourceId] = datasetFingerprint(entry.dataset);
      transformations[sourceId] = {
        title: entry.dataset.displayTitle || entry.dataset.title,
        rowsBefore: entry.raw.rows.length,
        rowsAfter: entry.dataset.rows.length,
        duplicatesRemoved: Math.max(0, entry.raw.rows.length - entry.dataset.rows.length),
        emptyRowsRemoved: entry.dataset.emptyRowsRemoved ?? 0,
        emptyColumnsRemoved: entry.dataset.emptyColumnsRemoved ?? 0,
      };
    }
    const bookUpdate = {
      title: created.book.title,
      summary: normalizeSummary(created.book.summary || created.book.title, LIMITS.bookSummary),
      description: truncateText(created.book.description ? textToHtml(created.book.description) : `<p>${normalizeSummary(created.book.summary || created.book.title, LIMITS.bookSummary)}</p>`, LIMITS.description),
    };
    if (created.book.license) bookUpdate.license = created.book.license;
    if (created.book.tags.length > 0) bookUpdate.tags = created.book.tags;
    try {
      await client.updateBook(created.id, bookUpdate);
      await client.updateStructure(created.id, finalized.structure);
    } catch (error) {
      throw new InputError(`知识库「${created.book.title}」已创建（ID ${created.id}），但写入结构失败：${error.message}`);
    }
    const dependencies = relationRecords.filter((relation) => relation.fromBook === created.book.key).map((relation) => relation.toBook)
      .filter((key) => key !== created.book.key);
    const plan = planForBook({
      book: created.book,
      createdId: created.id,
      schemaNotes: finalized.notes,
      schemaWarnings: finalized.warnings,
      structure: finalized.structure,
      schemaTables: finalized.schema.tables,
      sources,
      dataHashes,
      transformations,
      options: {
        dedupe,
        mode: args.mode === 'batch' ? 'batch' : 'single',
        concurrency: Math.min(8, Math.max(1, Number(args.concurrency) || 1)),
        batchSize: Math.min(10_000, Math.max(1, Number(args.batchSize) || 1000)),
      },
      session,
      workspace,
      groupId,
      dependencies,
    });
    await savePlan(settings, plan);
    plans.push({ plan, book: created.book, id: created.id });
  }

  // Upload target books before the books that reference them.
  const remaining = new Map(plans.map((item) => [item.book.key, item]));
  const ordered = [];
  while (remaining.size > 0) {
    const next = [...remaining.values()].find((item) => {
      const deps = relationRecords.filter((relation) => relation.fromBook === item.book.key).map((relation) => relation.toBook);
      return deps.every((key) => key === item.book.key || !remaining.has(key));
    }) || remaining.values().next().value;
    ordered.push(next);
    remaining.delete(next.book.key);
  }
  return { books: createdBooks, plans: ordered, relations: relationRecords.map((relation) => ({
    fromBook: relation.fromBook,
    fromTable: relation.fromTable,
    fromColumn: relation.fromColumn,
    toBook: relation.toBook,
    toTable: relation.toTable,
    toColumn: relation.toColumn,
    fromBookId: idByKey.get(relation.fromBook),
    toBookId: idByKey.get(relation.toBook),
  })), groupId, settings, workspace, client, session };
}
