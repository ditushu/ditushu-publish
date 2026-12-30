import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteSelection } from '../lib/selection.js';

test('selection builds a local SQLite subset and can cap rows per table', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-selection-'));
  const source = path.join(tempDir, 'source.sqlite3');
  const db = new DatabaseSync(source);
  db.exec(`
    CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE offices (id INTEGER PRIMARY KEY, title TEXT);
    INSERT INTO people VALUES (1, 'a'), (2, 'b'), (3, 'c');
    INSERT INTO offices VALUES (1, 'x'), (2, 'y');
  `);
  db.close();
  try {
    const selected = await createSqliteSelection({
      dataFiles: [source],
      tables: ['people', 'offices'],
      limitRows: 2,
      settings: { stateDir: path.join(tempDir, 'state') },
    });
    assert.equal(selected.tables.length, 2);
    assert.deepEqual(selected.tables.map((table) => [table.name, table.rows]), [['people', 2], ['offices', 2]]);
    const subset = new DatabaseSync(selected.dataFiles[0], { readOnly: true });
    try {
      const names = subset.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name);
      assert.deepEqual(names, ['offices', 'people']);
      assert.equal(subset.prepare('SELECT COUNT(*) AS n FROM people').get().n, 2);
    } finally {
      subset.close();
    }
    const cached = await createSqliteSelection({
      dataFiles: [source],
      tables: ['people', 'offices'],
      limitRows: 2,
      settings: { stateDir: path.join(tempDir, 'state') },
    });
    assert.equal(cached.cached, true);
    assert.equal(cached.dataFiles[0], selected.dataFiles[0]);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
