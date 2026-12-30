import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveTitleFromDescription,
  parseDateOnly,
  parseNumber,
  slugify,
  summaryFromDescriptionText,
  textToHtml,
  truncateText,
  uniqueId,
} from '../lib/util.js';

test('slugify keeps meaningful pinyin identifiers under the 16 character field limit', () => {
  assert.equal(slugify('类别', { maxLength: 16 }), 'lei_bie');
  assert.equal(slugify('任职时间-原文记录', { maxLength: 16 }), 'ren_zhi_yuan_wen');
  assert.equal(slugify('任职时间-公历年', { maxLength: 16 }), 'ren_zhi_gong_li');
  assert.equal(slugify('离职时间-原文记录', { maxLength: 16 }), 'li_zhi_yuan_wen');
  assert.equal(slugify('Start Year', { maxLength: 16 }), 'start_year');
  assert.ok(slugify('清代嘉庆至宣统间官员数据库', { maxLength: 32 }).length <= 32);
});

test('uniqueId allocates stable suffixes without exceeding the platform limit', () => {
  const used = new Set(['title']);
  assert.equal(uniqueId('title', used, 16), 'title_2');
  assert.equal(uniqueId('a_very_long_field_name', used, 16).length <= 16, true);
  const longBase = 'abcdefghijklmnop';
  const first = uniqueId(longBase, used, 16);
  assert.equal(first, 'abcdefghijklmnop');
  assert.equal(uniqueId(longBase, used, 16), 'abcdefghijklmn_2');
});

test('date and number parsing handle mixed humanistic source values', () => {
  assert.equal(parseDateOnly('1795'), null);
  assert.equal(parseDateOnly('2020/1/2'), '2020-01-02');
  assert.equal(parseDateOnly('2020年1月2日'), '2020-01-02');
  assert.equal(parseDateOnly('2020-01-02 12:30'), '2020-01-02');
  assert.equal(parseNumber('1,234'), 1234);
  assert.equal(parseNumber('1827-1828'), null);
});

test('title and summary extraction use the first substantive paragraph', () => {
  const doc = '《清代嘉庆至宣统间官员数据库》简介\n\n《清代嘉庆至宣统间地方官员数据库》是清代嘉庆朝至宣统朝中央专属机构和地方官员数据库。基于地方志等资料。\n\n1. 作者简介\n\n胡鹏。';
  assert.equal(deriveTitleFromDescription(doc), '清代嘉庆至宣统间官员数据库');
  const summary = summaryFromDescriptionText(doc);
  assert.match(summary, /清代嘉庆至宣统间地方官员数据库/u);
  assert.ok(Array.from(summary).length <= 64);
});

test('plain text becomes safe rich text and truncation counts characters', () => {
  assert.equal(textToHtml('第一段\n\n第二段\n换行'), '<p>第一段</p><p>第二段<br>换行</p>');
  assert.equal(textToHtml('<p>已有 HTML</p><script>bad()</script>'), '<p>已有 HTML</p>');
  assert.equal(truncateText('知识库发布', 2), '知识');
});
