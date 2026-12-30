import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadDataFile, cleanDatasetForPlan, describeSource, loadSourceDataset } from '../lib/data.js';
import { suggestSchema } from '../lib/infer.js';
import { finalizeSchema } from '../lib/schema.js';

function lineFeature(name, next) {
  return {
    name,
    style: { href: 'shan' },
    type: 'LineString',
    coord: [[100, 30], [101, 31]],
    ...(next ? { next } : {}),
  };
}

test('old flat .ageeye files become a styled line table with collection metadata', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-ageeye-old-'));
  try {
    const file = path.join(temp, '山脉测试.ageeye');
    await fs.writeFile(file, JSON.stringify({
      version: '5.0.0',
      title: '山脉测试图',
      description: '<p>这是一幅测试山脉地图。</p>',
      tags: ['中国', '自然'],
      center: 'auto',
      zoom: 'auto',
      styleSheets: [
        { id: 'default', title: '默认', type: 'Mix', symbol: {} },
        { id: 'shan', title: '山脉', type: 'LineString', symbol: { lineColor: '#FF0000', lineWidth: 5, textLabel: 1, textSize: 12, textFill: '#0000AA' } },
      ],
      tileLayer: [{ id: 'base', type: 'web', name: 'bingVector', opacity: 1 }],
      begin: 'a',
      layers: {
        a: lineFeature('测试山', 'b'),
        b: lineFeature('第二山'),
      },
    }), 'utf8');

    const loaded = await loadDataFile(file);
    assert.equal(loaded.length, 1);
    const [dataset] = loaded;
    assert.equal(dataset.title, '山脉');
    assert.equal(dataset.collection.title, '山脉测试图');
    assert.equal(dataset.collection.baseTile, 'tiandituTerrain');
    assert.deepEqual(dataset.collection.tags, ['中国', '自然']);
    assert.equal(dataset.rows.length, 2);
    const described = describeSource(dataset.source);
    assert.equal(described.ageeyeLayer, 'flat');
    assert.equal(described.ageeyeGeometry, 'linestring');
    const reloaded = await loadSourceDataset(described);
    assert.equal(reloaded.rows.length, 2);

    const cleaned = cleanDatasetForPlan(dataset, { dedupe: 'exact' });
    const finalized = finalizeSchema(suggestSchema([cleaned]), [cleaned], {
      bookTitle: dataset.collection.title,
      mapTitle: dataset.collection.mapTitle,
    });
    const table = finalized.schema.tables[0];
    assert.equal(table.title, '山脉');
    assert.equal(table.dictionary, false);
    assert.equal(table.fields.find((field) => field.sourceColumn === '类别').id, 'lei_bie');
    assert.match(table.description, /山脉测试图/u);
    const map = finalized.structure.maps[0];
    assert.equal(map.title, '山脉测试图');
    assert.equal(map.layers[0].tile, 'tiandituTerrain');
    const layer = map.layers.find((item) => item.table === table.id);
    assert.deepEqual(layer.fields, ['lei_bie', 'title']);
    assert.deepEqual(layer.style[0].filter, ['==', 'lei_bie', '山脉']);
    assert.equal(layer.style[0].symbol.lineColor, '#FF0000');
    assert.ok(layer.style.some((style) => style.renderPlugin.type === 'text'));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test('new layered .ageeye files split point and line tables and preserve ageeye center and zoom', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-ageeye-new-'));
  try {
    const file = path.join(temp, '军事测试.ageeye');
    await fs.writeFile(file, JSON.stringify({
      version: '5.0.1',
      title: '军事测试图',
      description: '<p>测试军事地图。</p>',
      tags: ['历史', '军事'],
      center: [111.5, 32.5],
      zoom: 7.2,
      styleSheets: {
        city: { id: 'city', title: '城市', type: 'Point', symbol: { marker: 'icon-text', lineColor: '#1E90FF', textSize: 14, textFill: '#000000', zoom: [7, 18] } },
        river: { id: 'river', title: '河流', type: 'LineString', symbol: { lineColor: '#00AAAA', lineWidth: 2, zoom: [7, 18] } },
      },
      styleSheetOrder: ['city', 'river'],
      layers: [
        { id: 'base', type: 'web', name: 'arcgisGEBCO', display: 1 },
        { id: 'basicMark', type: 'basicMark', name: '标注图层', begin: 'g1' },
      ],
      features: {
        basicMark: {
          g1: { name: '先秦', children: 'p1', next: 'g2', style: { zoom: [7, 18] } },
          p1: { name: '测试城', type: 'Point', coord: [110, 31], style: { href: 'city' }, next: 'l1' },
          l1: { name: '测试河', type: 'LineString', coord: [[110, 31], [111, 32]], style: { href: 'river' }, next: null },
          g2: { name: '山脉', children: 'p2' },
          p2: { name: '测试山', type: 'Point', coord: [111, 33], style: { href: 'city' } },
        },
      },
    }), 'utf8');

    const loaded = await loadDataFile(file);
    assert.equal(loaded.length, 2);
    const point = loaded.find((dataset) => dataset.geometryType === 'point');
    const line = loaded.find((dataset) => dataset.geometryType === 'linestring');
    assert.equal(point.title, '城市');
    assert.equal(line.title, '河流');
    assert.equal(point.collection.baseTile, 'terrain');
    assert.deepEqual(point.collection.center, [111.5, 32.5]);
    assert.equal(point.collection.zoom, 7.2);
    const pointCategory = point.ageeye.categories.find((category) => category.value === '城市');
    const lineCategory = line.ageeye.categories.find((category) => category.value === '河流');
    assert.ok(pointCategory);
    assert.ok(lineCategory);

    const datasets = loaded.map((dataset) => cleanDatasetForPlan(dataset, { dedupe: 'exact' }));
    const finalized = finalizeSchema(suggestSchema(datasets), datasets, {
      bookTitle: point.collection.title,
      mapTitle: point.collection.mapTitle,
    });
    const map = finalized.structure.maps[0];
    assert.equal(map.center[0], 111.5);
    assert.equal(map.center[1], 32.5);
    assert.equal(map.zoom, 7.2);
    const pointTable = finalized.schema.tables.find((table) => table.title === '城市');
    const pointLayer = map.layers.find((layer) => layer.table === pointTable.id);
    assert.ok(pointLayer.style.some((style) => style.renderPlugin.type === 'icon'));
    assert.ok(pointLayer.style.some((style) => style.renderPlugin.type === 'text'));
    assert.deepEqual(pointLayer.style[0].filter, ['==', 'lei_bie', '城市']);
    assert.equal(pointLayer.style[0].symbol[0].markerFill, '#333333');
    assert.ok(pointLayer.style[0].symbol[0].markerHeight <= 6);
    const cityLabel = pointLayer.style.find((style) => style.renderPlugin.type === 'text');
    assert.equal(cityLabel.symbol.textHorizontalAlignment, 'left');
    assert.ok(cityLabel.symbol.textDx > 0);
    assert.equal(cityLabel.symbol.textDy, 0);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
