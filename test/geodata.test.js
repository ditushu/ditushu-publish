import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { loadDataFile, cleanDatasetForPlan, describeSource, loadSourceDataset } from '../lib/data.js';
import { suggestSchema } from '../lib/infer.js';
import { finalizeSchema } from '../lib/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures', 'prov_pts');

test('a zipped projected Shapefile is reprojected, titled, and styled', async () => {
  const files = ['prov_pts.shp', 'prov_pts.dbf', 'prov_pts.prj', 'prov_pts.cpg'];
  const entries = {};
  for (const name of files) {
    entries[name] = new Uint8Array(await fs.readFile(path.join(fixtureDir, name)));
  }
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-zip-test-'));
  const zipPath = path.join(tempDir, 'prov_pts.zip');
  try {
    await fs.writeFile(zipPath, zipSync(entries));
    const datasets = await loadDataFile(zipPath);
    assert.equal(datasets.length, 1);
    const dataset = datasets[0];
    assert.equal(dataset.source.format, 'zip');
    assert.equal(dataset.source.archiveEntry, 'prov_pts.shp');
    assert.equal(dataset.source.crs, 'EPSG:4326');
    assert.equal(dataset.displayTitle, '省');
    assert.equal(dataset.geometryType, 'point');
    assert.equal(dataset.rows.length, 3);
    assert.ok(Math.abs(dataset.geometry[0].coordinates[0] - 116.4) < 0.001);
    assert.ok(Math.abs(dataset.geometry[0].coordinates[1] - 39.9) < 0.001);
    assert.match(dataset.notes.join(' '), /WGS84/u);

    const cleaned = cleanDatasetForPlan(dataset);
    const finalized = finalizeSchema(suggestSchema([cleaned]), [cleaned], {
      mapTitle: '清代1820年地图',
      bookTitle: 'CHGIS 测试',
    });
    const main = finalized.schema.tables.find((table) => !table.dictionary);
    assert.equal(main.title, '省');
    assert.equal(main.id, 'prov_pts');
    const title = main.fields.find((field) => field.id === 'title');
    assert.equal(title.title, '简体名');
    assert.equal(title.sourceColumn, 'NAME_CH');
    assert.equal(finalized.structure.maps.length, 1);
    const map = finalized.structure.maps[0];
    assert.equal(map.title, '清代1820年地图');
    assert.equal(map.layers[0].tile, 'tiandituTerrain');
    const layer = map.layers.find((item) => item.type === 'geojson');
    assert.equal(layer.table, 'prov_pts');
    assert.ok(layer.style.some((style) => style.renderPlugin?.type === 'icon'));
    assert.ok(layer.style.some((style) => style.renderPlugin?.type === 'text'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('mixed GeoJSON splits into polygon and line layers and keeps describable sources', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-mixed-geojson-'));
  const file = path.join(tempDir, '中国_省 (3).geojson');
  try {
    await fs.writeFile(file, JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { name: '示例省', gb: '156000000' }, geometry: { type: 'Polygon', coordinates: [[[100, 30], [101, 30], [101, 31], [100, 30]]] } },
        { type: 'Feature', properties: { name: '境界线', gb: '' }, geometry: { type: 'LineString', coordinates: [[100, 30], [101, 30]] } },
      ],
    }), 'utf8');
    const datasets = await loadDataFile(file);
    assert.equal(datasets.length, 3);
    assert.deepEqual(datasets.map((dataset) => dataset.displayTitle), ['中国省级行政区', '中国省级行政区标注', '省级境界线']);
    assert.deepEqual(datasets.map((dataset) => dataset.source.geometryFamily), ['polygon', 'label-point', 'linestring']);
    for (const dataset of datasets) {
      const described = describeSource(dataset.source);
      assert.equal(described.geometryFamily, dataset.source.geometryFamily);
      const loaded = await loadSourceDataset(described);
      assert.equal(loaded.geometryType, dataset.geometryType);
      assert.equal(loaded.rows.length, dataset.rows.length);
    }
    const cleaned = datasets.map((dataset) => cleanDatasetForPlan(dataset, { dedupe: 'exact' }));
    const finalized = finalizeSchema(suggestSchema(cleaned), cleaned, { bookTitle: '行政区划', mapTitle: '中国行政区划' });
    assert.equal(finalized.schema.tables.find((table) => table.title === '中国省级行政区').description, '天地图下载的中国省级行政区划面数据。');
    const polygonLayer = finalized.structure.maps[0].layers.find((layer) => layer.table === finalized.schema.tables.find((table) => table.title === '中国省级行政区').id);
    assert.ok(!polygonLayer.style.some((style) => style.renderPlugin?.type === 'text'));
    const lineLayer = finalized.structure.maps[0].layers.find((layer) => layer.table === finalized.schema.tables.find((table) => table.title === '省级境界线').id);
    assert.ok(!lineLayer.style.some((style) => style.renderPlugin?.type === 'text'));
    const labelLayer = finalized.structure.maps[0].layers.find((layer) => layer.table === finalized.schema.tables.find((table) => table.title === '中国省级行政区标注').id);
    assert.ok(labelLayer.style.some((style) => style.renderPlugin?.type === 'text'));
    assert.ok(!labelLayer.style.some((style) => style.renderPlugin?.type === 'icon'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

function pointInRing(point, ring) {
  const [x, y] = point;
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
    const [xi, yi] = ring[index];
    const [xj, yj] = ring[previous];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInPolygon(point, polygon) {
  return pointInRing(point, polygon[0]) && !polygon.slice(1).some((hole) => pointInRing(point, hole));
}

function pointInGeometry(point, geometry) {
  if (geometry.type === 'Polygon') return pointInPolygon(point, geometry.coordinates);
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.some((polygon) => pointInPolygon(point, polygon));
  }
  return false;
}

test('label points stay inside concave polygons, avoid holes, and use the largest multipolygon part', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-label-points-'));
  const file = path.join(tempDir, '中国_省 (3).geojson');
  const concave = [[[0, 0], [4, 0], [4, 4], [3, 4], [3, 1], [1, 1], [1, 4], [0, 4], [0, 0]]];
  const holed = [
    [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
    [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]],
  ];
  try {
    await fs.writeFile(file, JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { name: '凹形省', gb: '1' }, geometry: { type: 'Polygon', coordinates: concave } },
        { type: 'Feature', properties: { name: '带洞省', gb: '2' }, geometry: { type: 'Polygon', coordinates: holed } },
        {
          type: 'Feature',
          properties: { name: '多部件省', gb: '3' },
          geometry: { type: 'MultiPolygon', coordinates: [concave, [[[20, 0], [21, 0], [21, 1], [20, 1], [20, 0]]]] },
        },
      ],
    }), 'utf8');
    const datasets = await loadDataFile(file);
    const polygons = datasets.find((dataset) => dataset.geometryType === 'polygon');
    const labels = datasets.find((dataset) => dataset.displayTitle === '中国省级行政区标注');
    assert.equal(polygons.geometry.length, 3);
    assert.equal(labels.geometry.length, 3);
    assert.equal(pointInPolygon([2, 5 / 3], concave), false, 'fixture centroid should fall outside the concave polygon');
    assert.equal(pointInPolygon([5, 5], holed), false, 'fixture centroid should fall in the hole');
    for (let index = 0; index < polygons.geometry.length; index += 1) {
      const point = labels.geometry[index].coordinates;
      assert.equal(pointInGeometry(point, polygons.geometry[index]), true, `${labels.rows[index][0]} label must be inside its own polygon`);
    }
    const multipartPoint = labels.geometry[2].coordinates;
    assert.equal(pointInPolygon(multipartPoint, concave), true, 'multipart label should use the largest component');
    assert.equal(pointInPolygon(multipartPoint, [[[20, 0], [21, 0], [21, 1], [20, 1], [20, 0]]]), false);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

function makeDataset(title, displayTitle, geometryType, geometry) {
  const rows = geometry.map((_, index) => [`${displayTitle}${index + 1}`]);
  return {
    id: `ds_${title}`,
    title,
    displayTitle,
    format: 'geojson',
    source: { file: `memory/${title}.geojson`, format: 'geojson', jsonPath: [] },
    headers: ['NAME_CH'],
    rows,
    geometry,
    geometryType,
    rowNumbers: rows.map((_, index) => index + 1),
    originalRows: rows.length,
    emptyRowsRemoved: 0,
    emptyColumnsRemoved: 0,
    duplicateRows: 0,
    notes: [],
  };
}

test('multiple geometry layers share one map with hierarchical zoom thresholds', () => {
  const square = { type: 'Polygon', coordinates: [[[110, 30], [111, 30], [111, 31], [110, 31], [110, 30]]] };
  const square2 = { type: 'Polygon', coordinates: [[[112, 32], [113, 32], [113, 33], [112, 33], [112, 32]]] };
  const datasets = [
    makeDataset('prov_pgn', '省界', 'polygon', [square]),
    makeDataset('pref_pgn', '府界', 'polygon', [square2]),
    makeDataset('coded_rvr_lin', '河道', 'linestring', [{ type: 'LineString', coordinates: [[110, 30], [111, 31]] }]),
    makeDataset('lks_pgn', '湖泊', 'polygon', [square2]),
    makeDataset('prov_pts', '省', 'point', [{ type: 'Point', coordinates: [110, 30] }]),
    makeDataset('pref_pts', '府', 'point', [{ type: 'Point', coordinates: [112, 32] }]),
    makeDataset('cnty_pts', '县', 'point', [{ type: 'Point', coordinates: [113, 33] }]),
    makeDataset('twn_pts', '镇', 'point', [{ type: 'Point', coordinates: [114, 34] }]),
  ];
  const finalized = finalizeSchema(suggestSchema(datasets), datasets, {
    mapTitle: '测试地图',
    bookTitle: '测试知识库',
  });
  const map = finalized.structure.maps[0];
  assert.equal(map.title, '测试地图');
  const layers = map.layers.filter((layer) => layer.type === 'geojson');
  assert.deepEqual(layers.map((layer) => layer.table), [
    'coded_rvr_lin', 'lks_pgn', 'prov_pgn', 'pref_pgn',
    'prov_pts', 'pref_pts', 'cnty_pts', 'twn_pts',
  ]);

  const byTable = new Map(layers.map((layer) => [layer.table, layer]));
  const river = byTable.get('coded_rvr_lin');
  assert.equal(river.style[0].symbol.visible.stops[1][0], 8);
  const lake = byTable.get('lks_pgn');
  assert.equal(lake.style[0].symbol.visible.stops[1][0], 8);
  const province = byTable.get('prov_pgn');
  assert.deepEqual(province.style[1].symbol.visible.stops, [[1, true], [6, false]]);
  const prefecture = byTable.get('pref_pgn');
  assert.equal(prefecture.style[0].symbol.visible.stops[1][0], 6);

  const provincePoint = byTable.get('prov_pts');
  assert.equal(provincePoint.style[0].symbol[0].visible.stops[1][0], 5);
  assert.deepEqual(provincePoint.style[1].symbol.visible.stops, [[1, true], [9, false]]);
  assert.equal(byTable.get('pref_pts').style[0].symbol[0].visible.stops[1][0], 6.5);
  assert.equal(byTable.get('cnty_pts').style[0].symbol[0].visible.stops[1][0], 9);
  assert.equal(byTable.get('twn_pts').style[0].symbol[0].visible.stops[1][0], 10);
});
