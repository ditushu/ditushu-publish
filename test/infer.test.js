import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestSchema } from '../lib/infer.js';

test('large sorted datasets are sampled across the full range for dictionary detection', () => {
  const rows = [];
  for (let index = 0; index < 30000; index += 1) {
    rows.push([index + 1, `人物${index + 1}`, index < 20000 ? 'A' : `分类${index}`]);
  }
  const dataset = {
    id: 'large',
    format: 'json',
    title: 'large',
    headers: ['id', 'name', 'category'],
    rows,
    rowNumbers: rows.map((_row, index) => index + 1),
    notes: [],
  };
  const schema = suggestSchema([dataset]);
  assert.equal(schema.tables.length, 1);
  const category = schema.tables[0].fields.find((field) => field.sourceColumn === 'category');
  assert.ok(category);
  assert.notEqual(category.type, 'foreign');
});

test('CBDB table and field names get recognizable Chinese titles and descriptions', () => {
  const rows = [[1, '张三', '安惇'], [2, '李四', '安邡']];
  const dataset = {
    id: 'cbdb',
    format: 'sqlite',
    title: 'BIOG_MAIN',
    headers: ['c_personid', 'c_name', 'c_name_chn'],
    rows,
    rowNumbers: [1, 2],
    notes: [],
  };
  const schema = suggestSchema([dataset]);
  const table = schema.tables[0];
  assert.equal(table.title, '人物主档');
  assert.match(table.description, /CBDB 人物主档/u);
  const idField = table.fields.find((field) => field.sourceColumn === 'c_personid');
  assert.equal(idField.title, '人物 ID');
  assert.match(idField.hint, /人物唯一编号/u);
  const title = table.fields.find((field) => field.id === 'title');
  assert.equal(title.title, '姓名（中文）');
});

test('explicitly disabled dictionaries keep categorical strings as local fields', () => {
  const rows = [[1, '张三', '文官'], [2, '李四', '武官'], [3, '王五', '文官']];
  const dataset = {
    id: 'small',
    format: 'json',
    title: 'small',
    headers: ['id', 'name', 'category'],
    rows,
    rowNumbers: [1, 2, 3],
    notes: [],
  };
  const schema = suggestSchema([dataset], { dictionaries: false });
  assert.equal(schema.tables.length, 1);
  assert.equal(schema.tables[0].fields.find((field) => field.sourceColumn === 'category').type, 'string');
});
