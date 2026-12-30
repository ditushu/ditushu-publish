import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zipSync } from 'fflate';
import { analyzeSqlite, analyzeFiles } from '../lib/analyze.js';

function makeDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE BIOG_MAIN (c_personid INTEGER PRIMARY KEY, c_name TEXT);
    CREATE TABLE ADDR_CODES (c_addr_id INTEGER PRIMARY KEY, c_addr_name TEXT);
    CREATE TABLE BIOG_ADDR_DATA (
      c_personid INTEGER, c_addr_id INTEGER, c_sequence INTEGER,
      PRIMARY KEY (c_personid, c_addr_id, c_sequence)
    );
    CREATE TABLE ALTNAME_DATA (
      c_personid INTEGER, c_alt_name_chn TEXT,
      PRIMARY KEY (c_personid, c_alt_name_chn)
    );
    INSERT INTO BIOG_MAIN VALUES (1, '张三'), (2, '李四');
    INSERT INTO ADDR_CODES VALUES (10, '北京'), (11, '上海');
    INSERT INTO BIOG_ADDR_DATA VALUES (1, 10, 1), (2, 11, 1);
    INSERT INTO ALTNAME_DATA VALUES (1, '三郎');
  `);
  db.close();
}

test('SQLite analysis finds large-table risk and infers person/place relationships', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-analysis-'));
  const dbPath = path.join(tempDir, 'sample.sqlite3');
  try {
    makeDb(dbPath);
    const analysis = await analyzeSqlite(
      { file: dbPath, format: 'sqlite', dbPath, metadata: [] },
      { sampleRows: 2 },
    );
    assert.equal(analysis.tables.length, 4);
    assert.equal(analysis.totalRows, 7);
    const byName = new Map(analysis.tables.map((table) => [table.name, table]));
    assert.equal(byName.get('BIOG_MAIN').rows, 2);
    assert.equal(byName.get('BIOG_MAIN').primaryKey[0], 'c_personid');
    const personEdges = byName.get('BIOG_ADDR_DATA').relationships.filter((edge) => edge.toTable === 'BIOG_MAIN');
    assert.ok(personEdges.some((edge) => edge.fromColumn === 'c_personid'));
    const addrEdges = byName.get('BIOG_ADDR_DATA').relationships.filter((edge) => edge.toTable === 'ADDR_CODES');
    assert.ok(addrEdges.some((edge) => edge.fromColumn === 'c_addr_id'));
    assert.ok(byName.get('ALTNAME_DATA').relationships.some((edge) => edge.toTable === 'BIOG_MAIN'));
    assert.equal(byName.get('BIOG_MAIN').risk, '低');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('analysis reads a zipped SQLite database and writes report, fields, and Mermaid files', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-analysis-zip-'));
  const dbPath = path.join(tempDir, 'sample.sqlite3');
  const zipPath = path.join(tempDir, 'latest.zip');
  const workspace = path.join(tempDir, 'workspace');
  const stateDir = path.join(tempDir, 'state');
  try {
    makeDb(dbPath);
    const dbBytes = new Uint8Array(await fs.readFile(dbPath));
    const metadata = Buffer.from(JSON.stringify({
      sqlite_filename: 'sample.sqlite3',
      generated_at_utc: '2026-01-01T00:00:00Z',
    }), 'utf8');
    await fs.writeFile(zipPath, zipSync({
      'sample.sqlite3': dbBytes,
      'metadata.json': new Uint8Array(metadata),
    }));
    const result = await analyzeFiles({
      dataFiles: [zipPath],
      requirements: '只关注人物和地址',
      reportTitle: '测试分析',
      sampleRows: 1,
      settings: { stateDir },
      workspace,
    });
    assert.equal(result.tableCount, 4);
    assert.equal(result.totalRows, 7);
    assert.equal(result.analyses[0].source.format, 'zip-sqlite');
    assert.equal(result.analyses[0].source.archiveEntry, 'sample.sqlite3');
    assert.match(await fs.readFile(result.paths.report, 'utf8'), /只关注人物和地址/u);
    assert.match(await fs.readFile(result.paths.report, 'utf8'), /BIOG_MAIN/u);
    assert.match(await fs.readFile(result.paths.tables, 'utf8'), /c_personid/u);
    assert.match(await fs.readFile(result.paths.diagram, 'utf8'), /erDiagram/u);
    assert.match(await fs.readFile(result.paths.html, 'utf8'), /mermaid/u);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
