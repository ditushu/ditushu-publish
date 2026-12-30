import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { prepareMultiBooks } from '../lib/multibook.js';
import { runUpload, planSummary } from '../lib/upload.js';

function makeDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE places (c_addr_id INTEGER PRIMARY KEY, c_addr_name TEXT);
    CREATE TABLE people (c_personid INTEGER PRIMARY KEY, c_name TEXT, c_addr_id INTEGER);
    CREATE TABLE kin (c_personid INTEGER, c_kin_id INTEGER);
    INSERT INTO places VALUES (10, '北京'), (11, '上海');
    INSERT INTO people VALUES (1, '张三', 10), (2, '李四', 11);
    INSERT INTO kin VALUES (1, 2);
  `);
  db.close();
}

class FakeClient {
  constructor() {
    this.nextBookId = 100;
    this.store = new Map();
    this.structures = new Map();
    this.books = [];
  }

  async createBook(title) {
    const id = this.nextBookId++;
    this.books.push({ id, title });
    return { id };
  }

  async updateBook() {
    return {};
  }

  async updateStructure(bookId, structure) {
    this.structures.set(bookId, structure);
    return {};
  }

  table(tableId) {
    if (!this.store.has(tableId)) this.store.set(tableId, new Map());
    return this.store.get(tableId);
  }

  async insertDocument(_bookId, tableId, doc) {
    const table = this.table(tableId);
    if (table.has(doc._id)) throw new Error('duplicate key');
    table.set(doc._id, { ...doc });
    return { ...doc };
  }

  async getDocument(_bookId, tableId, documentId) {
    const table = this.store.get(tableId);
    if (table?.has(documentId)) return { ...table.get(documentId) };
    const error = new Error('not found');
    error.status = 404;
    throw error;
  }

  async batchImport(_bookId, tableId, docs, cover) {
    const table = this.table(tableId);
    if (cover) table.clear();
    for (const doc of docs) table.set(doc._id ?? `generated-${table.size}`, { ...doc });
    return null;
  }
}

test('multi-book supports per-table row limits and field selection while keeping relation columns', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-multibook-fields-'));
  const dbPath = path.join(tempDir, 'sample.sqlite3');
  try {
    makeDb(dbPath);
    const client = new FakeClient();
    const session = { user: { id: 7 }, baseUrl: 'https://example.test', siteUrl: 'https://example.test' };
    const settings = { stateDir: path.join(tempDir, 'state') };
    const result = await prepareMultiBooks({
      args: {
        dataFiles: [dbPath],
        books: [
          { key: 'places', title: '地点', tables: [{ name: 'places', limitRows: 1 }] },
          { key: 'people', title: '人物', tables: [{ name: 'people', fields: ['c_personid', 'c_name'], limitRows: 1 }] },
        ],
        relations: [
          { fromBook: 'people', fromTable: 'people', fromColumn: 'c_addr_id', toBook: 'places', toTable: 'places', toColumn: 'c_addr_id' },
        ],
      },
      client,
      settings,
      workspace: path.join(tempDir, 'workspace'),
      session,
    });
    const places = result.plans.find((item) => item.book.key === 'places').plan;
    const people = result.plans.find((item) => item.book.key === 'people').plan;
    const placesTable = places.schema.tables.find((table) => table.title === 'places');
    const peopleTable = people.schema.tables.find((table) => table.title === 'people');
    assert.equal(placesTable.idField, 'c_addr_id');
    assert.ok(peopleTable.fields.some((field) => field.sourceColumn === 'c_addr_id' && field.type === 'foreign'));
    assert.ok(peopleTable.fields.some((field) => field.sourceColumn === 'c_name'));
    assert.ok(!peopleTable.fields.some((field) => field.sourceColumn === 'c_addr_id' && field.type === 'string'));
    for (const item of result.plans) {
      await runUpload({ plan: item.plan, client, onProgress: () => {} });
      assert.equal(planSummary(item.plan).totals.failed, 0);
    }
    assert.equal(client.table(placesTable.id).size, 1);
    assert.equal(client.table(peopleTable.id).size, 1);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('multi-book plan preserves target keys and creates cross-book foreign fields', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ditushu-multibook-'));
  const dbPath = path.join(tempDir, 'sample.sqlite3');
  try {
    makeDb(dbPath);
    const client = new FakeClient();
    const session = { user: { id: 7 }, baseUrl: 'https://example.test', siteUrl: 'https://example.test' };
    const settings = { stateDir: path.join(tempDir, 'state') };
    const result = await prepareMultiBooks({
      args: {
        dataFiles: [dbPath],
        books: [
          { key: 'places', title: '地点', tables: [{ name: 'places' }] },
          { key: 'people', title: '人物', tables: [{ name: 'people' }] },
          { key: 'kin', title: '亲属关系', tables: [{ name: 'kin' }] },
        ],
        relations: [
          { fromBook: 'people', fromTable: 'people', fromColumn: 'c_addr_id', toBook: 'places', toTable: 'places', toColumn: 'c_addr_id' },
          { fromBook: 'kin', fromTable: 'kin', fromColumn: 'c_personid', toBook: 'people', toTable: 'people', toColumn: 'c_personid' },
          { fromBook: 'kin', fromTable: 'kin', fromColumn: 'c_kin_id', toBook: 'people', toTable: 'people', toColumn: 'c_personid' },
        ],
      },
      client,
      settings,
      workspace: path.join(tempDir, 'workspace'),
      session,
    });
    assert.deepEqual(result.plans.map((item) => item.book.key), ['places', 'people', 'kin']);
    const people = result.plans.find((item) => item.book.key === 'people').plan;
    const places = result.plans.find((item) => item.book.key === 'places').plan;
    const kin = result.plans.find((item) => item.book.key === 'kin').plan;
    const peopleTable = people.schema.tables.find((table) => table.title === 'people');
    const kinTable = kin.schema.tables.find((table) => table.title === 'kin');
    const placesTable = places.schema.tables.find((table) => table.title === 'places');
    assert.equal(peopleTable.idField, 'c_personid');
    assert.equal(placesTable.idField, 'c_addr_id');
    const addrField = peopleTable.fields.find((field) => field.type === 'foreign');
    assert.equal(addrField.table, placesTable.id);
    assert.equal(addrField.book, places.bookId);
    assert.equal(kinTable.fields.filter((field) => field.type === 'foreign').length, 2);

    for (const item of result.plans) {
      await runUpload({ plan: item.plan, client, onProgress: () => {} });
      assert.equal(planSummary(item.plan).totals.failed, 0);
    }
    const placesRecords = client.table(placesTable.id);
    assert.deepEqual([...placesRecords.keys()].sort(), ['10', '11']);
    const peopleRecords = client.table(peopleTable.id);
    assert.deepEqual([...peopleRecords.keys()].sort(), ['1', '2']);
    assert.equal(peopleRecords.get('1')[addrField.id], '10');
    const kinRecords = client.table(kinTable.id);
    assert.equal(kinRecords.size, 1);
    const kinRecord = [...kinRecords.values()][0];
    assert.ok(Object.values(kinRecord).includes('1'));
    assert.ok(Object.values(kinRecord).includes('2'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
