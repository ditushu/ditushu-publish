import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';
import initSqlJs from 'sql.js';
import { cleanDatasetForPlan, loadDataFile } from '../lib/data.js';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-data-test-'));
}

test('Excel header detection skips a title row and keeps source row numbers', async () => {
  const dir = await makeTempDir();
  try {
    const file = path.join(dir, 'officials.xlsx');
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([
      ['某数据库', null, null, null],
      ['姓名', '出生年', '类别', '备注'],
      [null, null, null, null],
      ['张三', 1900, '文官', '备注1'],
      ['李四', '1901', '武官', null],
      ['张三', 1900, '文官', '备注1'],
    ]);
    XLSX.utils.book_append_sheet(workbook, sheet, '数据表');
    XLSX.writeFile(workbook, file);
    const [dataset] = await loadDataFile(file);
    assert.equal(dataset.headerRow, 2);
    assert.equal(dataset.originalRows, 3);
    assert.equal(dataset.emptyRowsRemoved, 1);
    assert.equal(dataset.rows.length, 3);
    assert.equal(dataset.duplicateRows, 1);
    assert.deepEqual(dataset.rowNumbers, [4, 5, 6]);
    assert.deepEqual(dataset.headers, ['姓名', '出生年', '类别', '备注']);
    assert.deepEqual(dataset.rows[0], ['张三', 1900, '文官', '备注1']);
    const cleaned = cleanDatasetForPlan(dataset, { dedupe: 'exact' });
    assert.equal(cleaned.rows.length, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GeoJSON features become rows with a separate point geometry column', async () => {
  const dir = await makeTempDir();
  try {
    const file = path.join(dir, 'places.geojson');
    await fs.writeFile(file, JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { 名称: '甲地', 年份: 1801 }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } },
        { type: 'Feature', properties: { 名称: '乙地', 年份: 1802 }, geometry: { type: 'Point', coordinates: [121.5, 31.2] } },
        { type: 'Feature', properties: { 名称: '甲地', 年份: 1801 }, geometry: { type: 'Point', coordinates: [117.4, 40.9] } },
      ],
    }), 'utf8');
    const [dataset] = await loadDataFile(file);
    assert.equal(dataset.format, 'geojson');
    assert.equal(dataset.geometryType, 'point');
    assert.deepEqual(dataset.headers, ['名称', '年份']);
    assert.equal(dataset.rows.length, 3);
    assert.equal(dataset.duplicateRows, 0);
    assert.equal(dataset.geometry[0].type, 'Point');
    assert.equal(dataset.geometry[0].coordinates[0], 116.4);
    const cleaned = cleanDatasetForPlan(dataset, { dedupe: 'exact' });
    assert.equal(cleaned.rows.length, 3);
    assert.equal(cleaned.geometry.length, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SQLite tables are discovered as datasets and BLOBs become empty values', async () => {
  const dir = await makeTempDir();
  try {
    const file = path.join(dir, 'records.db');
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.run('CREATE TABLE people (name TEXT, born INTEGER, payload BLOB)');
    db.run('INSERT INTO people (name, born, payload) VALUES (?, ?, ?)', ['张三', 1900, new Uint8Array([1, 2])]);
    db.run('INSERT INTO people (name, born, payload) VALUES (?, ?, ?)', ['李四', 1901, null]);
    await fs.writeFile(file, Buffer.from(db.export()));
    db.close();
    const datasets = await loadDataFile(file);
    assert.equal(datasets.length, 1);
    assert.equal(datasets[0].title, 'people');
    assert.deepEqual(datasets[0].headers, ['name', 'born', 'payload']);
    assert.equal(datasets[0].rows.length, 2);
    assert.equal(datasets[0].rows[0][2], null);
    assert.equal(datasets[0].rows[1][0], '李四');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CSV files are loaded through the same tabular pipeline', async () => {
  const dir = await makeTempDir();
  try {
    const file = path.join(dir, 'sample.csv');
    await fs.writeFile(file, '姓名,年份,类别\n张三,1801,文官\n李四,1802,武官\n', 'utf8');
    const [dataset] = await loadDataFile(file);
    assert.deepEqual(dataset.headers, ['姓名', '年份', '类别']);
    assert.equal(dataset.rows.length, 2);
    assert.equal(dataset.rows[0][0], '张三');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
