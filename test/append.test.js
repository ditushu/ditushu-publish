import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadDataFile, cleanDatasetForPlan, describeSource } from '../lib/data.js';
import { suggestSchema } from '../lib/infer.js';
import { finalizeSchema } from '../lib/schema.js';
import { datasetFingerprint, runUpload, planSummary } from '../lib/upload.js';
import { loadPlan, savePlan } from '../lib/plan.js';
import { prepareAppendPlan } from '../lib/append.js';

class FakeClient {
  constructor() { this.store = new Map(); this.updates = []; }
  async updateBook(bookId, data) { this.updates.push(['book', bookId, data]); return {}; }
  async updateStructure(bookId, structure) { this.updates.push(['structure', bookId, structure.tables.length]); return {}; }
  table(id) { if (!this.store.has(id)) this.store.set(id, new Map()); return this.store.get(id); }
  async insertDocument(_bookId, tableId, doc) { this.table(tableId).set(doc._id, { ...doc }); return doc; }
  async getDocument() { throw new Error('not found'); }
  async batchImport(_bookId, tableId, docs, cover) {
    if (cover) this.table(tableId).clear();
    for (const doc of docs) this.table(tableId).set(doc._id, { ...doc });
    return null;
  }
}

function featureCollection(features) {
  return JSON.stringify({ type: 'FeatureCollection', features });
}

test('append adds new layers to an existing plan and applies the modern administrative theme', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-append-'));
  try {
    const province = path.join(temp, '中国_省 (1).geojson');
    const county = path.join(temp, '中国_县 (1).geojson');
    const polygon = (name) => ({ type: 'Feature', properties: { name, gb: '1' }, geometry: { type: 'Polygon', coordinates: [[[100, 30], [101, 30], [101, 31], [100, 30]]] } });
    const line = (name) => ({ type: 'Feature', properties: { name, gb: '' }, geometry: { type: 'LineString', coordinates: [[100, 30], [101, 30]] } });
    await fs.writeFile(province, featureCollection([polygon('示例省'), line('境界线')]), 'utf8');
    await fs.writeFile(county, featureCollection([polygon('示例县'), line('境界线')]), 'utf8');

    const rawDatasets = await loadDataFile(province);
    const datasets = rawDatasets.map((dataset) => cleanDatasetForPlan(dataset, { dedupe: 'exact' }));
    const finalized = finalizeSchema(suggestSchema(datasets), datasets, { bookTitle: '中国省市区划', mapTitle: '中国省市区划' });
    const sources = {};
    const dataHashes = {};
    for (const dataset of datasets) {
      sources[dataset.id] = describeSource(dataset.source);
      dataHashes[dataset.id] = datasetFingerprint(dataset);
    }
    const progress = { dictionaries: {}, tables: {} };
    for (const table of finalized.schema.tables) {
      if (table.sourceId) {
        const dataset = datasets.find((item) => item.id === table.sourceId);
        progress.tables[table.id] = { done: dataset.rows.length, total: dataset.rows.length, uploaded: dataset.rows.length, failed: 0, skipped: 0, warnings: 0, errors: [], warningSamples: [] };
      }
    }
    await savePlan({ stateDir: temp }, {
      version: 1,
      bookId: '999',
      title: '中国省市区划',
      summary: '测试',
      description: '<p>测试</p>',
      tags: [],
      userId: 7,
      workspace: temp,
      baseUrl: 'https://example.test',
      siteUrl: 'https://example.test',
      schema: finalized.schema,
      structure: finalized.structure,
      sources,
      dataHashes,
      options: { dedupe: 'exact', mode: 'single', concurrency: 1, batchSize: 1000 },
      progress,
      inputs: { dataFiles: [province] },
    });

    const client = new FakeClient();
    const prepared = await prepareAppendPlan({
      args: { bookId: '999', dataFiles: [county], title: '中国省市县区划', description: '加入县级数据', mapTitle: '中国省市县区划' },
      client,
      session: { user: { id: 7 }, baseUrl: 'https://example.test', siteUrl: 'https://example.test' },
      settings: { stateDir: temp },
      workspace: temp,
    });
    const plan = await loadPlan({ stateDir: temp }, '999');
    assert.equal(prepared.addedTables.length, 3);
    assert.equal(plan.schema.tables.length, finalized.schema.tables.length + 3);
    assert.equal(plan.title, '中国省市县区划');
    const map = plan.structure.maps[0];
    assert.equal(map.title, '中国省市县区划');
    const provinceLayer = map.layers.find((layer) => layer.table === finalized.schema.tables.find((table) => table.title === '中国省级行政区').id);
    assert.equal(provinceLayer.style.find((style) => style.renderPlugin?.type === 'line').symbol.lineColor, '#2563EB');
    const countyLayer = map.layers.find((layer) => layer.table === plan.schema.tables.find((table) => table.title === '中国县级行政区').id);
    assert.equal(countyLayer.style.find((style) => style.renderPlugin?.type === 'line').symbol.lineColor, '#10B981');
    const countyLabel = map.layers.find((layer) => layer.table === plan.schema.tables.find((table) => table.title === '中国县级行政区标注').id);
    assert.equal(countyLabel.style.find((style) => style.renderPlugin?.type === 'text').symbol.textFill, '#047857');

    await runUpload({ plan, client, onProgress: () => {} });
    const summary = planSummary(plan);
    assert.equal(summary.totals.failed, 0);
    assert.equal(client.table(plan.schema.tables.find((table) => table.title === '中国县级行政区').id).size, 1);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
