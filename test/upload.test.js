import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanDatasetForPlan, describeSource, loadDataFile } from '../lib/data.js';
import { finalizeSchema } from '../lib/schema.js';
import { datasetFingerprint, planSummary, runUpload, writePendingSnapshot } from '../lib/upload.js';
import { DitushuError } from '../lib/errors.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(here, 'fixtures', name);

async function makePlan(file, mode = 'single', extraOptions = {}) {
  const raw = (await loadDataFile(file))[0];
  const dataset = cleanDatasetForPlan(raw, { dedupe: 'exact' });
  const finalized = finalizeSchema(null, [dataset]);
  const sourceId = finalized.schema.tables.find((table) => !table.dictionary)?.sourceId;
  const sources = {};
  for (const source of new Set(finalized.schema.tables.map((table) => table.sourceId).filter(Boolean))) {
    sources[source] = describeSource(dataset.source);
  }
  return {
    version: 1,
    bookId: '999',
    title: '自动化测试知识库',
    baseUrl: 'https://example.test',
    siteUrl: 'https://example.test',
    workspace: null,
    userId: 1,
    schema: finalized.schema,
    sources,
    dataHashes: { [sourceId]: datasetFingerprint(dataset) },
    options: { dedupe: 'exact', mode, ...extraOptions },
    progress: { dictionaries: {}, tables: {} },
  };
}

class FakeClient {
  constructor(options = {}) {
    this.options = options;
    this.store = new Map();
    this.inserts = [];
    this.batchImports = [];
    this.lookups = [];
    this.generatedKey = 0;
  }

  table(tableId) {
    if (!this.store.has(tableId)) this.store.set(tableId, new Map());
    return this.store.get(tableId);
  }

  async insertDocument(_bookId, tableId, doc, _options) {
    this.inserts.push({ tableId, doc });
    if (this.options.failInsert?.(tableId, doc)) {
      throw new DitushuError('模拟的单条写入错误', { status: 400, data: { detail: '模拟的单条写入错误' } });
    }
    const table = this.table(tableId);
    if (table.has(doc._id)) {
      throw new DitushuError('duplicate key', { status: 500 });
    }
    table.set(doc._id, { ...doc });
    return { ...doc };
  }

  async getDocument(_bookId, tableId, documentId, _options) {
    this.lookups.push({ tableId, documentId });
    const table = this.store.get(tableId);
    if (table?.has(documentId)) return { ...table.get(documentId) };
    throw new DitushuError('not found', { status: 404 });
  }

  async getBook(_bookId) {
    return {
      structure: {
        tables: [...this.store.entries()].map(([id, records]) => ({
          id,
          statistics: { document_count: records.size },
        })),
      },
    };
  }

  async batchImport(_bookId, tableId, docs, cover, _options) {
    this.batchImports.push({ tableId, docs, cover });
    if (this.options.failBatch?.(tableId, docs)) {
      throw new DitushuError(this.options.batchErrorMessage || '批量导入失败', { status: 500 });
    }
    const table = this.table(tableId);
    if (cover) table.clear();
    for (const doc of docs) {
      const id = doc._id ?? `generated-${++this.generatedKey}`;
      table.set(id, { ...doc, _id: id });
    }
    return null;
  }
}

function mainTable(plan) {
  return plan.schema.tables.find((table) => !table.dictionary && table.sourceId);
}

test('single-record upload creates dictionary records, links them, and deduplicates rows', async () => {
  const plan = await makePlan(fixture('sample.json'));
  const fake = new FakeClient();
  const progress = [];
  await runUpload({ plan, client: fake, onProgress: (line) => progress.push(line) });
  const summary = planSummary(plan);

  assert.equal(summary.totals.records, 3);
  assert.equal(summary.totals.uploaded, 3);
  assert.equal(summary.totals.failed, 0);
  assert.equal(summary.totals.dictionaryRecords, 2);
  assert.equal(summary.totals.dictionaryUploaded, 2);

  const main = mainTable(plan);
  assert.equal(fake.table(main.id).size, 3);
  const dictionary = plan.schema.tables.find((table) => table.dictionary);
  assert.equal(fake.table(dictionary.id).size, 2);
  const categoryField = main.fields.find((field) => field.title === '类别');
  const categoryRecords = [...fake.table(dictionary.id).values()];
  const wen = categoryRecords.find((record) => record.title === '文官');
  const zhang = [...fake.table(main.id).values()].find((record) => record.title === '张三');
  assert.equal(zhang[categoryField.id], wen._id);
  assert.equal(zhang.nian_fen, 1795);
  assert.ok(progress.some((line) => line.includes('上传')));
});

test('type conversion failures are warnings when the field is optional', async () => {
  const plan = await makePlan(fixture('years.json'));
  const fake = new FakeClient();
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const summary = planSummary(plan);
  assert.equal(summary.totals.records, 20);
  assert.equal(summary.totals.uploaded, 20);
  assert.equal(summary.totals.failed, 0);
  assert.equal(summary.totals.warnings, 1);
  assert.match(summary.tables[0].warningSamples[0].message, /1820-1821/u);
  const main = mainTable(plan);
  const last = [...fake.table(main.id).values()].find((record) => record.title === '甲20');
  assert.equal(last.nian_fen, undefined);
});

test('single mode supports a configurable concurrency without changing results', async () => {
  const plan = await makePlan(fixture('sample.json'), 'single');
  plan.options.concurrency = 3;
  const fake = new FakeClient();
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const summary = planSummary(plan);
  assert.equal(summary.totals.uploaded, 3);
  assert.equal(summary.totals.failed, 0);
  assert.equal(summary.totals.records, 3);
  assert.equal(plan.progress.tables[mainTable(plan).id].done, 3);
});

test('a failed single record is reported without stopping the rest', async () => {
  const plan = await makePlan(fixture('sample.json'));
  const fake = new FakeClient({ failInsert: (_table, doc) => doc.title === '李四' });
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const summary = planSummary(plan);
  assert.equal(summary.totals.records, 3);
  assert.equal(summary.totals.uploaded, 2);
  assert.equal(summary.totals.failed, 1);
  assert.equal(summary.tables[0].errors.length, 1);
  assert.match(summary.tables[0].errors[0].message, /模拟的单条写入错误/u);
  assert.equal(summary.tables[0].errors[0].rowNumber, 2);
});

test('an existing document recovers a duplicate-key error after an interrupted upload', async () => {
  const plan = await makePlan(fixture('sample.json'));
  const main = mainTable(plan);
  const fake = new FakeClient();
  fake.table(main.id).set('r1', { _id: 'r1', title: '已有记录' });
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const summary = planSummary(plan);
  assert.equal(summary.totals.uploaded, 3);
  assert.equal(summary.totals.failed, 0);
  assert.ok(fake.lookups.some((entry) => entry.tableId === main.id && entry.documentId === 'r1'));
});

test('batch mode uses the import endpoint and records one batch', async () => {
  const plan = await makePlan(fixture('sample.json'), 'batch');
  const fake = new FakeClient();
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const summary = planSummary(plan);
  const main = mainTable(plan);
  assert.equal(summary.totals.uploaded, 3);
  assert.equal(summary.totals.failed, 0);
  assert.equal(fake.batchImports.length, 1);
  assert.equal(fake.batchImports[0].tableId, main.id);
  assert.equal(fake.batchImports[0].docs.length, 3);
  assert.equal(fake.batchImports[0].cover, true);
});

test('batch mode splits large tables into append chunks without explicit keys', async () => {
  const plan = await makePlan(fixture('sample.json'), 'batch', { batchSize: 2 });
  const fake = new FakeClient();
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const summary = planSummary(plan);
  const main = mainTable(plan);
  assert.equal(summary.totals.uploaded, 3);
  assert.equal(summary.totals.failed, 0);
  assert.equal(fake.batchImports.length, 2);
  assert.equal(fake.batchImports[0].cover, true);
  assert.equal(fake.batchImports[0].docs.length, 2);
  assert.equal(fake.batchImports[1].cover, false);
  assert.equal(fake.batchImports[1].docs.length, 1);
  assert.equal(fake.batchImports[1].docs[0]._id, undefined);
  assert.equal(fake.table(main.id).size, 3);
});

test('batch resume reconciles a committed chunk whose response was lost', async () => {
  const plan = await makePlan(fixture('sample.json'), 'batch', { batchSize: 2 });
  const main = mainTable(plan);
  plan.progress.tables[main.id] = {
    done: 1,
    total: 3,
    uploaded: 1,
    failed: 0,
    skipped: 0,
    warnings: 0,
    errors: [],
    warningSamples: [],
  };
  const fake = new FakeClient();
  fake.table(main.id).set('r1', { _id: 'r1', title: '已写入' });
  fake.table(main.id).set('server-1', { _id: 'server-1', title: '已写入 2' });
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const progress = plan.progress.tables[main.id];
  assert.equal(progress.done, 3);
  assert.equal(fake.batchImports.length, 1);
  assert.equal(fake.batchImports[0].cover, false);
  assert.equal(fake.batchImports[0].docs.length, 1);
});

test('batch failure falls back to single-record upload without losing rows', async () => {
  const plan = await makePlan(fixture('sample.json'), 'batch');
  const fake = new FakeClient({ failBatch: () => true });
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const summary = planSummary(plan);
  assert.equal(summary.totals.uploaded, 3);
  assert.equal(summary.totals.failed, 0);
  assert.ok(fake.batchImports.length === 1);
  assert.equal(fake.inserts.filter((entry) => entry.tableId === mainTable(plan).id).length, 3);
  assert.match(summary.tables[0].notes[0], /批量导入失败/u);
});

test('a gateway HTML batch error is summarized without markup', async () => {
  const plan = await makePlan(fixture('sample.json'), 'batch');
  const fake = new FakeClient({
    failBatch: () => true,
    batchErrorMessage: '<html><head><title>504 Gateway Time-out</title></head><body>nginx</body></html>',
  });
  await runUpload({ plan, client: fake, onProgress: () => {} });
  const summary = planSummary(plan);
  assert.equal(summary.totals.uploaded, 3);
  assert.match(summary.tables[0].notes[0], /504 Gateway Time-out/u);
  assert.doesNotMatch(summary.tables[0].notes[0], /<html|<body/iu);
});

test('a changed source file is rejected instead of writing inconsistent data', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-publish-test-'));
  const tempFile = path.join(tempDir, 'data.json');
  try {
    await fs.copyFile(fixture('sample.json'), tempFile);
    const plan = await makePlan(tempFile);
    await fs.appendFile(tempFile, '\n', 'utf8');
    const content = JSON.parse(await fs.readFile(tempFile, 'utf8'));
    content.push({ 姓名: '赵六', 类别: '文官', 年份: 1798 });
    await fs.writeFile(tempFile, JSON.stringify(content), 'utf8');
    const fake = new FakeClient();
    await assert.rejects(
      () => runUpload({ plan, client: fake, onProgress: () => {} }),
      /源数据在创建知识库后发生了变化/u,
    );
    assert.equal(fake.inserts.length, 0);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('pending snapshot materializes schema, structure, and only rows past the server count', async () => {
  const plan = await makePlan(fixture('sample.json'), 'batch', { batchSize: 2 });
  plan.structure = { tables: [], maps: [], edges: [], ui: {} };
  const main = mainTable(plan);
  const dictionary = plan.schema.tables.find((table) => table.dictionary);
  plan.progress.tables[main.id] = {
    done: 1, total: 3, uploaded: 1, failed: 0, skipped: 0, warnings: 0,
    errors: [], warningSamples: [], errorsTruncated: false, warningSamplesTruncated: false, notes: [],
  };
  plan.progress.dictionaries[dictionary.id] = {
    done: 0, total: 2, uploaded: 0, failed: 0, errors: [], errorsTruncated: false,
  };
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-snapshot-test-'));
  const outputDir = path.join(parent, 'snapshot');
  try {
    const result = await writePendingSnapshot({
      plan,
      outputDir,
      remoteCounts: { [main.id]: 2, [dictionary.id]: 1 },
    });
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, 'utf8'));
    assert.equal(manifest.format, 'ditushu-pending-snapshot');
    assert.equal(manifest.remoteReconciled, true);
    assert.equal(manifest.totals.pendingMainRows, 1);
    assert.equal(manifest.totals.pendingDictionaryRows, 1);
    assert.equal(manifest.totals.pendingAllRows, 2);
    assert.equal(manifest.totals.pendingDocuments, 2);

    const mainMeta = manifest.tables.find((table) => table.id === main.id);
    assert.equal(mainMeta.plannedDone, 1);
    assert.equal(mainMeta.serverCount, 2);
    assert.equal(mainMeta.reconciledDone, 2);
    assert.equal(mainMeta.pendingRows, 1);
    assert.equal(mainMeta.validDocuments, 1);
    assert.equal(mainMeta.documentShape, 'batch-append');
    assert.equal(mainMeta.file, `pending/${main.id}.jsonl`);

    const mainLines = (await fs.readFile(path.join(outputDir, mainMeta.file), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(mainLines.length, 1);
    assert.equal(mainLines[0]._id, undefined);
    assert.ok(mainLines[0][main.titleField || 'title']);

    const dictionaryMeta = manifest.tables.find((table) => table.id === dictionary.id);
    assert.equal(dictionaryMeta.pendingRows, 1);
    assert.equal(dictionaryMeta.reconciledDone, 1);
    const dictionaryLines = (await fs.readFile(path.join(outputDir, dictionaryMeta.file), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(dictionaryLines.length, 1);
    assert.ok(dictionaryLines[0]._id);

    const snapshotPlan = JSON.parse(await fs.readFile(path.join(outputDir, 'plan.json'), 'utf8'));
    assert.equal(snapshotPlan.progress.tables[main.id].done, 2);
    assert.equal(snapshotPlan.progress.dictionaries[dictionary.id].done, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(outputDir, 'schema.json'), 'utf8')), plan.schema);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(outputDir, 'structure.json'), 'utf8')), plan.structure);
    assert.equal(plan.progress.tables[main.id].done, 1);
    assert.equal(plan.progress.dictionaries[dictionary.id].done, 0);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test('pending snapshot can export the full data set from row zero when requested', async () => {
  const plan = await makePlan(fixture('sample.json'), 'batch', { batchSize: 2 });
  plan.structure = { tables: [], maps: [], edges: [], ui: {} };
  const main = mainTable(plan);
  const dictionary = plan.schema.tables.find((table) => table.dictionary);
  plan.progress.tables[main.id] = {
    done: 2, total: 3, uploaded: 2, failed: 0, skipped: 0, warnings: 0,
    errors: [], warningSamples: [], errorsTruncated: false, warningSamplesTruncated: false, notes: [],
  };
  plan.progress.dictionaries[dictionary.id] = {
    done: 2, total: 2, uploaded: 2, failed: 0, errors: [], errorsTruncated: false,
  };
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-snapshot-test-'));
  const outputDir = path.join(parent, 'snapshot');
  try {
    const result = await writePendingSnapshot({
      plan,
      outputDir,
      includeUploaded: true,
      remoteCounts: { [main.id]: 3, [dictionary.id]: 2 },
    });
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, 'utf8'));
    assert.equal(manifest.includeUploaded, true);
    assert.equal(manifest.totals.pendingMainRows, 3);
    assert.equal(manifest.totals.pendingDictionaryRows, 2);
    assert.equal(manifest.totals.pendingDocuments, 5);
    const mainMeta = manifest.tables.find((table) => table.id === main.id);
    assert.equal(mainMeta.startRow, 0);
    assert.equal(mainMeta.validDocuments, 3);
    const mainLines = (await fs.readFile(path.join(outputDir, mainMeta.file), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(mainLines.length, 3);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});
