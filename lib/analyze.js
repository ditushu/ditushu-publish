import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { stateRoot } from './plan.js';
import { nowStamp, truncateText } from './util.js';
import { fieldHintFor, fieldTitleFor, tableDescriptionFor, tableTitleFor } from './infer.js';
import { InputError } from './errors.js';

const SQLITE_EXTENSIONS = new Set(['.sqlite', '.sqlite3', '.db']);
const HIGH_RISK_ROWS = 1_000_000;
const MEDIUM_RISK_ROWS = 500_000;
const REFERENCE_NAME = /(_CODES|_CODE|_TYPES?|_REL$|_TREE$|_REDUCTION$|_MOURNING(_STEPS)?$|^NIAN_HAO$|^DYNASTIES$|^CHORONYM_CODES$|^ADMIN_CAT_CODE_TYPE_REL$|^ASSOC_CODE_TYPE_REL$|^ENTRY_CODE_TYPE_REL$|^STATUS_CODE_TYPE_REL$|^TEXT_BIBLCAT_CODE_TYPE_REL$|^SOCIAL_INSTITUTION_ALTNAME_CODES$)/i;

function safeName(value) {
  return String(value ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'unknown';
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function normalizeColumn(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizeArchiveName(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function asNumber(value) {
  if (typeof value === 'bigint') return Number(value);
  return value;
}

function sampleValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return Number(value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `<binary ${value.length} bytes>`;
  if (typeof value === 'string') return truncateText(value, 160);
  if (typeof value === 'object') {
    try { return truncateText(JSON.stringify(value), 160); } catch { return '<object>'; }
  }
  return value;
}

function tableRisk(rows) {
  if (rows >= HIGH_RISK_ROWS) return '高（超过 100 万行）';
  if (rows >= MEDIUM_RISK_ROWS) return '中高（超过 50 万行）';
  if (rows >= 100_000) return '中（超过 10 万行）';
  return '低';
}

function isReferenceTable(table) {
  return REFERENCE_NAME.test(table.name);
}

function domainFor(table) {
  const name = table.name.toUpperCase();
  if (name === 'BIOG_MAIN') return '人物主档';
  if (/^(KIN_|ASSOC_)/.test(name)) return '人物关系';
  if (/^(ADDR_|BIOG_ADDR_|POSTED_TO_ADDR_|SOCIAL_INSTITUTION_ADDR|EVENTS_ADDR)/.test(name)) return '地理';
  if (/^(OFFICE_|POSTING_|POSTED_TO_OFFICE_|APPOINTMENT_|ASSUME_OFFICE_)/.test(name)) return '职官';
  if (/^(TEXT_|BIOG_TEXT_|BIOG_SOURCE_)/.test(name)) return '文献';
  if (/^(ENTRY_|STATUS_)/.test(name)) return '科举与身份';
  if (/^(SOCIAL_INSTITUTION_|BIOG_INST_)/.test(name)) return '机构';
  if (/^(EVENT_|EVENTS_)/.test(name)) return '事件';
  if (/^(ALTNAME_|MERGED_PERSON_|POSSESSION_)/.test(name)) return '人物资料';
  if (/^BIOG_/.test(name)) return '人物资料';
  if (isReferenceTable(table)) return '参考数据';
  return '其他';
}

function typeFamily(declared, samples) {
  const lower = String(declared || '').toLowerCase();
  if (/int|serial|bit|bool/.test(lower)) return 'int';
  if (/real|floa|doub|deci|nume/.test(lower)) return 'float';
  if (/date|time/.test(lower)) return 'date';
  if (/blob|binary/.test(lower)) return 'binary';
  if (lower) return 'string';
  const values = samples.flatMap((row) => Object.values(row)).filter((value) => value !== null && value !== undefined);
  if (values.length === 0) return 'unknown';
  if (values.every((value) => typeof value === 'number' && Number.isInteger(value))) return 'int';
  if (values.every((value) => typeof value === 'number')) return 'float';
  return 'string';
}

function simpleType(declared) {
  return String(declared || 'text').replace(/\([^)]*\)/g, '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 24) || 'text';
}

function cleanEntityName(name) {
  let value = String(name || 'table').replace(/[^a-zA-Z0-9_]/g, '_');
  if (!/^[a-zA-Z]/.test(value)) value = `T_${value}`;
  return value;
}

function listZipEntries(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (error, zipfile) => {
      if (error) { reject(error); return; }
      const entries = [];
      zipfile.on('error', reject);
      zipfile.on('entry', (entry) => {
        entries.push(entry);
        zipfile.readEntry();
      });
      zipfile.on('end', () => resolve(entries));
      zipfile.readEntry();
    });
  });
}

function readZipEntry(zipPath, target) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (error, zipfile) => {
      if (error) { reject(error); return; }
      zipfile.on('error', reject);
      zipfile.on('end', () => reject(new Error(`没有找到 ZIP 条目：${target}`)));
      zipfile.on('entry', (entry) => {
        if (normalizeArchiveName(entry.fileName) !== target) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError) { zipfile.close(); reject(streamError); return; }
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('error', (readError) => { zipfile.close(); reject(readError); });
          stream.on('end', () => { zipfile.close(); resolve(Buffer.concat(chunks)); });
        });
      });
      zipfile.readEntry();
    });
  });
}

async function extractZipEntry(zipPath, target, destination) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temp = `${destination}.part`;
  await new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (error, zipfile) => {
      if (error) { reject(error); return; }
      zipfile.on('error', reject);
      zipfile.on('end', () => reject(new Error(`没有找到 ZIP 条目：${target}`)));
      zipfile.on('entry', (entry) => {
        if (normalizeArchiveName(entry.fileName) !== target) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, async (streamError, stream) => {
          if (streamError) { zipfile.close(); reject(streamError); return; }
          try {
            await pipeline(stream, createWriteStream(temp));
            await fs.rename(temp, destination);
            zipfile.close();
            resolve();
          } catch (writeError) {
            zipfile.close();
            await fs.rm(temp, { force: true }).catch(() => {});
            reject(writeError);
          }
        });
      });
      zipfile.readEntry();
    });
  });
}

async function prepareZipSources(zipPath, settings) {
  const absolute = path.resolve(zipPath);
  const stat = await fs.stat(absolute);
  const entries = await listZipEntries(absolute);
  const files = new Map();
  for (const entry of entries) {
    const name = normalizeArchiveName(entry.fileName);
    if (!name || name.endsWith('/')) continue;
    files.set(name, entry);
  }
  const metadata = [];
  for (const [name, entry] of files) {
    if (!name.toLowerCase().endsWith('.json')) continue;
    if ((entry.uncompressedSize || 0) > 2 * 1024 * 1024) continue;
    try {
      const parsed = JSON.parse((await readZipEntry(absolute, name)).toString('utf8'));
      metadata.push({ name, data: parsed });
    } catch {
      // Non-JSON or irrelevant sidecar files are ignored.
    }
  }
  const namedSqlite = metadata
    .map((item) => item.data?.sqlite_filename)
    .filter((value) => typeof value === 'string' && value.length > 0);
  const sqliteEntries = [...files.entries()]
    .filter(([name]) => SQLITE_EXTENSIONS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => (b[1].uncompressedSize || 0) - (a[1].uncompressedSize || 0));
  if (sqliteEntries.length === 0) {
    throw new InputError(`ZIP 压缩包中没有找到 SQLite 数据库（.sqlite/.sqlite3/.db）：${absolute}`);
  }
  const chosen = [];
  for (const wanted of namedSqlite) {
    const entry = files.get(normalizeArchiveName(wanted));
    if (entry) chosen.push([normalizeArchiveName(wanted), entry]);
  }
  if (chosen.length === 0) chosen.push(sqliteEntries[0]);
  const cacheKey = crypto.createHash('sha1')
    .update(`${absolute}\u0000${stat.size}\u0000${stat.mtimeMs}`)
    .digest('hex')
    .slice(0, 16);
  const cacheDir = path.join(stateRoot(settings), 'files', cacheKey);
  const sources = [];
  for (const [name, entry] of chosen) {
    const destination = path.join(cacheDir, path.basename(name));
    let cached = null;
    try {
      const cachedStat = await fs.stat(destination);
      if (cachedStat.size === entry.uncompressedSize) cached = destination;
    } catch {
      // Cache miss.
    }
    const dbPath = cached || destination;
    if (!cached) await extractZipEntry(absolute, name, destination);
    sources.push({
      file: absolute,
      format: 'zip-sqlite',
      archiveEntry: name,
      dbPath,
      originalBytes: stat.size,
      tableBytes: entry.uncompressedSize,
      metadata: metadata.map((item) => item.data).filter((value) => value && typeof value === 'object'),
      cached: Boolean(cached),
    });
  }
  return sources;
}

export async function resolveSqliteInputs(dataFiles, settings) {
  return resolveSources(dataFiles, settings);
}

async function resolveSources(dataFiles, settings) {
  const sources = [];
  for (const file of dataFiles) {
    const absolute = path.resolve(file);
    const extension = path.extname(absolute).toLowerCase();
    if (SQLITE_EXTENSIONS.has(extension)) {
      sources.push({ file: absolute, format: 'sqlite', dbPath: absolute, originalBytes: (await fs.stat(absolute)).size, metadata: [] });
    } else if (extension === '.zip') {
      sources.push(...(await prepareZipSources(absolute, settings)));
    } else {
      throw new InputError(`数据分析工具目前只支持 SQLite 数据库或包含 SQLite 的 ZIP（收到 ${extension || '无扩展名'}）。普通表格、GeoJSON 等请使用 ditushu_inspect 或直接发布。`);
    }
  }
  return sources;
}

async function openSqlite(file) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    throw new InputError('当前 Node 运行时不支持内置 SQLite（需要 Node 22 的 node:sqlite）。');
  }
  return new DatabaseSync(file, { readOnly: true });
}

export async function analyzeSqlite(source, options = {}) {
  const db = await openSqlite(source.dbPath);
  const sampleRows = Math.max(0, Math.min(20, Number(options.sampleRows) || 5));
  try {
    const includes = (options.includeTables || []).map((item) => String(item));
    const excludes = (options.excludeTables || []).map((item) => String(item));
    const matches = (name) => {
      if (includes.length > 0 && !includes.some((pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i').test(name))) return false;
      if (excludes.some((pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i').test(name))) return false;
      return true;
    };
    const master = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const tableNames = master.map((item) => item.name).filter(matches);
    const tables = [];
    for (const object of master) {
      if (!tableNames.includes(object.name)) continue;
      const quoted = quoteIdentifier(object.name);
      const columns = db.prepare(`PRAGMA table_info(${quoted})`).all().map((column) => ({
        name: column.name,
        declaredType: column.type || '',
        notNull: Boolean(column.notnull),
        defaultValue: column.dflt_value ?? null,
        primaryKeyOrder: asNumber(column.pk) || 0,
      }));
      const primaryKey = columns.filter((column) => column.primaryKeyOrder > 0).sort((a, b) => a.primaryKeyOrder - b.primaryKeyOrder).map((column) => column.name);
      const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${quoted})`).all().map((key) => ({
        from: key.from,
        table: key.table,
        to: key.to,
      }));
      const indexes = [];
      for (const index of db.prepare(`PRAGMA index_list(${quoted})`).all()) {
        const info = db.prepare(`PRAGMA index_info(${quoteIdentifier(index.name)})`).all();
        indexes.push({ name: index.name, unique: Boolean(index.unique), columns: info.map((item) => item.name) });
      }
      let rows = null;
      let countError = null;
      try {
        rows = asNumber(db.prepare(`SELECT COUNT(*) AS n FROM ${quoted}`).get().n);
      } catch (error) {
        countError = error.message;
      }
      const samples = [];
      if (sampleRows > 0) {
        try {
          for (const row of db.prepare(`SELECT * FROM ${quoted} LIMIT ?`).all(sampleRows)) {
            const result = {};
            for (const column of columns) result[column.name] = sampleValue(row[column.name]);
            samples.push(result);
          }
        } catch {
          // A view may not be directly selectable by row.
        }
      }
      const columnsWithType = columns.map((column) => ({
        ...column,
        title: fieldTitleFor(column.name),
        description: fieldHintFor(column.name),
        family: typeFamily(column.declaredType, samples),
      }));
      const table = {
        name: object.name,
        title: tableTitleFor(object.name),
        description: tableDescriptionFor(object.name),
        type: object.type,
        sql: object.sql,
        rows,
        countError,
        columns: columnsWithType,
        primaryKey,
        uniqueColumns: indexes.filter((index) => index.unique && index.columns.length === 1).map((index) => index.columns[0]),
        indexes,
        foreignKeys,
        samples,
        reference: false,
        domain: '其他',
        risk: rows === null ? '未知' : tableRisk(rows),
      };
      tables.push(table);
    }
    inferRelationships(tables);
    for (const table of tables) {
      table.reference = isReferenceTable(table);
      table.domain = domainFor(table);
    }
    const groups = buildGroups(tables);
    return {
      source,
      tables,
      groups,
      totalRows: tables.reduce((sum, table) => sum + (table.rows ?? 0), 0),
      explicitForeignKeys: tables.reduce((sum, table) => sum + table.foreignKeys.length, 0),
    };
  } finally {
    db.close();
  }
}

function relationshipKey(edge) {
  return `${edge.fromTable}\u0000${edge.fromColumn}\u0000${edge.toTable}\u0000${edge.toColumn}`;
}

function inferRelationships(tables) {
  const byName = new Map(tables.map((table) => [table.name, table]));
  const singleTargets = new Map();
  const compositeTargets = [];
  for (const table of tables) {
    if (table.primaryKey.length === 1) {
      const key = normalizeColumn(table.primaryKey[0]);
      if (!singleTargets.has(key)) singleTargets.set(key, []);
      singleTargets.get(key).push({ table: table.name, column: table.primaryKey[0], rows: table.rows, reference: isReferenceTable(table) });
    } else if (table.primaryKey.length > 1) {
      compositeTargets.push(table);
    }
    for (const column of table.uniqueColumns) {
      const key = normalizeColumn(column);
      if (!singleTargets.has(key)) singleTargets.set(key, []);
      if (!singleTargets.get(key).some((item) => item.table === table.name && item.column === column)) {
        singleTargets.get(key).push({ table: table.name, column, rows: table.rows, reference: isReferenceTable(table) });
      }
    }
  }

  const semanticRules = [
    { key: 'cpersonid', pattern: /^(c_personid|c_kin_id|c_assoc_id|c_assoc_kin_id|c_assoc_claimer_id|c_tertiary_personid|c_merged_from_personid)$/i, label: '人物 ID' },
    { key: 'ctextid', pattern: /^(c_textid|c_source|c_index_year_source_id)$/i, label: '文献 ID' },
    { key: 'caddrid', pattern: /^(c_addr_id|c_index_addr_id|c_entry_addr_id|c_belongs_to|c_inst_addr_id)$/i, label: '地址 ID' },
    { key: 'cnianhaoid', pattern: /^c_.*nh_(code|id)$/i, label: '年号代码' },
    { key: 'cdy', pattern: /^c_dy$|^c_[a-z]+_dy$/i, label: '朝代代码' },
    { key: 'crangcode', pattern: /^c_.*_range$/i, label: '年份范围代码' },
    { key: 'caddrtype', pattern: /^(c_addr_type|c_index_addr_type_code)$/i, label: '地址类型代码' },
    { key: 'cnametypecode', pattern: /^(c_alt_name_type_code|c_name_type_code)$/i, label: '姓名类型代码' },
    { key: 'ctextcatcode', pattern: /^(c_bibl_cat_code|c_text_cat_code)$/i, label: '文献分类代码' },
    { key: 'ctexttypecode', pattern: /^(c_text_type_id|c_text_type_code)$/i, label: '文献类型代码' },
    { key: 'ccountrycode', pattern: /^(c_text_country|c_pub_country|c_country_code)$/i, label: '国家代码' },
    { key: 'cextantcode', pattern: /^c_extant$/i, label: '存佚代码' },
    { key: 'cofficeid', pattern: /^c_office_id_backup$/i, label: '官职 ID 备份' },
    { key: 'cofficetypenodeid', pattern: /^c_office_tree_id$/i, label: '职官树节点' },
    { key: 'ctextcattypeid', pattern: /^c_text_cat_type_id$/i, label: '文献分类类型' },
    { key: 'cadmincattypecode', pattern: /^c_admin_cat_type_code$/i, label: '政区分类类型' },
  ];

  for (const table of tables) {
    const edges = [];
    const seen = new Set();
    const add = (edge) => {
      const key = relationshipKey(edge);
      if (seen.has(key)) return;
      seen.add(key);
      edges.push(edge);
    };
    for (const column of table.columns) {
      const normalized = normalizeColumn(column.name);
      for (const target of singleTargets.get(normalized) || []) {
        if (target.table === table.name) continue;
        add({
          fromTable: table.name,
          fromColumn: column.name,
          toTable: target.table,
          toColumn: target.column,
          confidence: 'high',
          kind: target.reference ? 'primary-key' : 'primary-key',
          rule: '列名匹配主键',
        });
      }
      for (const rule of semanticRules) {
        if (!rule.pattern.test(column.name)) continue;
        for (const target of singleTargets.get(rule.key) || []) {
          if (target.table === table.name) continue;
          add({
            fromTable: table.name,
            fromColumn: column.name,
            toTable: target.table,
            toColumn: target.column,
            confidence: 'medium',
            kind: 'semantic',
            rule: rule.label,
          });
        }
      }
    }
    for (const target of compositeTargets) {
      if (target.name === table.name || !isReferenceTable(target)) continue;
      const sourceColumns = new Set(table.columns.map((column) => normalizeColumn(column.name)));
      const targetColumns = target.primaryKey.map(normalizeColumn);
      if (targetColumns.length > 1 && targetColumns.every((column) => sourceColumns.has(column))) {
        add({
          fromTable: table.name,
          fromColumn: target.primaryKey.map((key) => table.columns.find((column) => normalizeColumn(column.name) === normalizeColumn(key))?.name).filter(Boolean).join(' + '),
          toTable: target.name,
          toColumn: target.primaryKey.join(' + '),
          confidence: 'high',
          kind: 'composite',
          rule: '复合主键列全部匹配',
        });
      }
    }
    for (const fk of table.foreignKeys) {
      if (!byName.has(fk.table)) continue;
      add({
        fromTable: table.name,
        fromColumn: fk.from,
        toTable: fk.table,
        toColumn: fk.to || '',
        confidence: 'explicit',
        kind: 'explicit',
        rule: '数据库外键约束',
      });
    }
    table.relationships = edges;
    table.incoming = 0;
  }
  const byTable = new Map(tables.map((table) => [table.name, table]));
  for (const table of tables) {
    for (const edge of table.relationships) {
      const target = byTable.get(edge.toTable);
      if (target) target.incoming = (target.incoming || 0) + 1;
    }
  }
  for (const table of tables) {
    table.relationshipCount = table.relationships.length;
  }
}

function buildGroups(tables) {
  const groups = new Map();
  for (const table of tables) {
    const key = table.domain;
    if (!groups.has(key)) groups.set(key, { id: safeName(key), title: key, tables: [], totalRows: 0 });
    const group = groups.get(key);
    group.tables.push(table.name);
    group.totalRows += table.rows ?? 0;
  }
  const order = ['人物主档', '人物资料', '人物关系', '职官', '地理', '文献', '科举与身份', '机构', '事件', '参考数据', '其他'];
  return [...groups.values()].sort((a, b) => order.indexOf(a.title) - order.indexOf(b.title));
}

function buildRecommendations(analysis) {
  const tables = analysis.tables;
  const byName = new Map(tables.map((table) => [table.name, table]));
  const pick = (names) => names.filter((name) => byName.has(name));
  const referenceCodes = tables.filter((table) => table.reference).map((table) => table.name);
  const person = pick(['BIOG_MAIN']);
  const personRelated = pick([
    'ALTNAME_DATA', 'STATUS_DATA', 'ENTRY_DATA', 'BIOG_INST_DATA', 'MERGED_PERSON_DATA',
    'KIN_DATA', 'ASSOC_DATA', 'BIOG_ADDR_DATA', 'BIOG_TEXT_DATA', 'BIOG_SOURCE_DATA',
  ]);
  const books = [
    {
      id: 'people',
      title: '人物主档与身份',
      description: '以人物为核心，适合先建立可检索的人物主索引；跨库通过 c_personid 关联。',
      tables: [...person, ...pick(['ALTNAME_DATA', 'STATUS_DATA', 'ENTRY_DATA', 'BIOG_INST_DATA', 'MERGED_PERSON_DATA'])],
    },
    {
      id: 'relations',
      title: '人物关系',
      description: '亲属、社会关系及关系代码表；人物表可跨库指向人物主档。',
      tables: pick(['KIN_DATA', 'ASSOC_DATA', 'KINSHIP_CODES', 'ASSOC_CODES', 'ASSOC_TYPES', 'ASSOC_CODE_TYPE_REL', 'KIN_MOURNING', 'KIN_MOURNING_STEPS', 'KINREL_REDUCTION']),
    },
    {
      id: 'offices',
      title: '职官与任职',
      description: '官职、任职、任职地址和任命类型；跨库关联人物与地址。',
      tables: pick(['OFFICE_CODES', 'POSTING_DATA', 'POSTED_TO_OFFICE_DATA', 'POSTED_TO_ADDR_DATA', 'OFFICE_CODE_TYPE_REL', 'OFFICE_TYPE_TREE', 'OFFICE_CATEGORIES', 'APPOINTMENT_CODES', 'APPOINTMENT_TYPES', 'APPOINTMENT_CODE_TYPE_REL', 'ASSUME_OFFICE_CODES']),
    },
    {
      id: 'places',
      title: '地理与地址',
      description: '历史地名、归属关系和地址代码；跨库关联人物与职官。',
      tables: pick(['ADDR_CODES', 'ADDR_BELONGS_DATA', 'BIOG_ADDR_CODES', 'BIOG_ADDR_DATA', 'POSTED_TO_ADDR_DATA', 'SOCIAL_INSTITUTION_ADDR', 'SOCIAL_INSTITUTION_ADDR_TYPES', 'EVENTS_ADDR']),
    },
    {
      id: 'texts',
      title: '文献与出处',
      description: '文献、版本、人物著述和出处；BIOG_SOURCE_DATA 超过 100 万行，建议单独评估或抽样。',
      tables: pick(['TEXT_CODES', 'TEXT_INSTANCE_DATA', 'TEXT_BIBLCAT_CODES', 'TEXT_BIBLCAT_CODE_TYPE_REL', 'TEXT_BIBLCAT_TYPES', 'TEXT_TYPE', 'TEXT_ROLE_CODES', 'BIOG_TEXT_DATA', 'BIOG_SOURCE_DATA']),
    },
    {
      id: 'events-institutions',
      title: '机构与事件',
      description: '社会机构、人物机构经历和事件。',
      tables: pick(['SOCIAL_INSTITUTION_CODES', 'SOCIAL_INSTITUTION_ADDR', 'SOCIAL_INSTITUTION_NAME_CODES', 'SOCIAL_INSTITUTION_TYPES', 'SOCIAL_INSTITUTION_ADDR_TYPES', 'BIOG_INST_DATA', 'EVENTS_DATA', 'EVENTS_ADDR', 'EVENT_CODES']),
    },
  ].map((book) => {
    const tableDetails = book.tables.map((name) => byName.get(name)).filter(Boolean);
    return {
      ...book,
      tableRows: tableDetails.reduce((sum, table) => sum + (table.rows ?? 0), 0),
      tables: tableDetails.map((table) => ({ name: table.name, rows: table.rows })),
    };
  });
  const allCodeCount = referenceCodes.length;
  return {
    books,
    notes: [
      `共 ${tables.length} 张表、${analysis.totalRows.toLocaleString()} 行；显式外键 ${analysis.explicitForeignKeys} 个，关系主要依靠列名与主键推断。`,
      `超过 100 万行的表：${tables.filter((table) => (table.rows ?? 0) >= HIGH_RISK_ROWS).map((table) => `${table.name}（${table.rows.toLocaleString()}）`).join('、') || '无'}。`,
      `超过 50 万行的表：${tables.filter((table) => (table.rows ?? 0) >= MEDIUM_RISK_ROWS).length} 张。`,
      `参考/代码表 ${allCodeCount} 张，可随主库或单独成库；跨库关系建议保留 c_personid、c_addr_id、c_office_id、c_textid 等主键列。`,
      '建议不要把全部 560 多万行一次性上传到地图书；先选择人物主档或按主题拆库，必要时对超大表抽样。',
    ],
  };
}

function mermaidType(column) {
  return simpleType(column.declaredType);
}

function erDiagram(tables, relationships) {
  const lines = ['erDiagram'];
  for (const table of tables) {
    const name = cleanEntityName(table.name);
    if (table.primaryKey.length === 0) {
      lines.push(`  ${name}`);
    } else {
      lines.push(`  ${name} {`);
      for (const key of table.primaryKey) {
        const column = table.columns.find((item) => item.name === key);
        lines.push(`    ${mermaidType(column)} ${cleanEntityName(key)} PK`);
      }
      lines.push('  }');
    }
  }
  const merged = new Map();
  for (const edge of relationships) {
    const key = `${edge.toTable}\u0000${edge.fromTable}`;
    if (!merged.has(key)) merged.set(key, []);
    if (edge.fromColumn && !merged.get(key).includes(edge.fromColumn)) merged.get(key).push(edge.fromColumn);
  }
  for (const [key, columns] of merged) {
    const [toTable, fromTable] = key.split('\u0000');
    const label = columns.join(', ').slice(0, 80);
    lines.push(`  ${cleanEntityName(toTable)} ||--o{ ${cleanEntityName(fromTable)} : "${label}"`);
  }
  return `${lines.join('\n')}\n`;
}

function overviewMermaid(analysis) {
  const books = analysis.recommendations?.books ?? buildRecommendations(analysis).books;
  const ids = new Map(books.map((book, index) => [book.id, `B_${index + 1}`]));
  const lines = ['flowchart LR'];
  for (const book of books) {
    const label = `${book.title}<br/>${book.tables.length} 表 / ${Number(book.tableRows).toLocaleString()} 行`;
    lines.push(`  ${ids.get(book.id)}["${label}"]`);
  }
  const shared = [
    ['relations', 'people', 'c_personid, c_kin_id, c_assoc_id'],
    ['people', 'offices', 'c_personid'],
    ['people', 'places', 'c_personid, c_addr_id'],
    ['people', 'texts', 'c_personid, c_textid'],
    ['people', 'events-institutions', 'c_personid, c_inst_code'],
    ['offices', 'places', 'c_addr_id'],
    ['places', 'events-institutions', 'c_addr_id'],
  ];
  for (const [from, to, label] of shared) {
    if (!ids.has(from) || !ids.has(to)) continue;
    lines.push(`  ${ids.get(from)} ---|共享 ${label}| ${ids.get(to)}`);
  }
  return `${lines.join('\n')}\n`;
}

function coreRelationships(analysis) {
  const sortedTargets = [...analysis.tables].sort((a, b) => (b.incoming || 0) - (a.incoming || 0));
  const topTargets = sortedTargets.slice(0, 12).map((table) => table.name);
  const topRows = [...analysis.tables].sort((a, b) => (b.rows ?? 0) - (a.rows ?? 0)).slice(0, 12).map((table) => table.name);
  const selected = new Set([...topTargets, ...topRows, 'BIOG_MAIN', 'BIOG_ADDR_DATA', 'BIOG_SOURCE_DATA', 'KIN_DATA', 'ASSOC_DATA', 'POSTED_TO_OFFICE_DATA']);
  return analysis.tables.filter((table) => selected.has(table.name));
}

function renderMarkdown(analysis, options, paths) {
  const tables = analysis.tables;
  const recommendations = buildRecommendations(analysis);
  const topTables = [...tables].sort((a, b) => (b.rows ?? 0) - (a.rows ?? 0)).slice(0, 20);
  const highRisk = tables.filter((table) => (table.rows ?? 0) >= HIGH_RISK_ROWS);
  const mediumRisk = tables.filter((table) => (table.rows ?? 0) >= MEDIUM_RISK_ROWS);
  const references = tables.filter((table) => table.reference).length;
  const overviewMmd = overviewMermaid(analysis);
  const core = coreRelationships(analysis);
  const coreEdges = core.flatMap((table) => table.relationships.filter((edge) => core.some((item) => item.name === edge.toTable)));
  const coreMmd = erDiagram(core, coreEdges);
  const lines = [];
  lines.push(`# ${options.reportTitle || '数据分析报告'}`);
  lines.push('');
  lines.push(`生成时间：${new Date().toISOString()}`);
  lines.push(`数据源：${options.dataFiles.join('、')}`);
  if (options.requirements) lines.push(`用户关注：${options.requirements}`);
  lines.push('');
  lines.push('## 结论摘要');
  lines.push('');
  lines.push(`- 共 **${tables.length}** 张表，**${analysis.totalRows.toLocaleString()}** 行数据；显式外键 **${analysis.explicitForeignKeys}** 个。`);
  lines.push(`- 参考/代码表 **${references}** 张；没有数据库外键约束时，关系由列名、主键和命名规则推断，需要在发布方案中确认。`);
  lines.push(`- 超过 100 万行的表：**${highRisk.length}** 张；超过 50 万行的表：**${mediumRisk.length}** 张。`);
  lines.push('- 该规模不建议一次性全量上传。建议先确认发布范围，并按主题拆分为多个知识库；跨库关系通过主键列关联。');
  lines.push('');
  lines.push('### 最大的表');
  lines.push('');
  lines.push('| 表 | 中文名称 | 行数 | 列数 | 主键 | 领域 | 风险 |');
  lines.push('| --- | --- | ---: | ---: | --- | --- | --- |');
  for (const table of topTables) {
    lines.push(`| ${table.name} | ${table.title} | ${(table.rows ?? 0).toLocaleString()} | ${table.columns.length} | ${table.primaryKey.join(', ') || '无'} | ${table.domain} | ${table.risk} |`);
  }
  lines.push('');
  lines.push('## 建议选择');
  lines.push('');
  lines.push('请先确认是只分析，还是继续发布；如发布，请选择表/主题、是否限制行数，以及单库或多库。以下拆分为候选方案，不是自动发布结果：');
  lines.push('');
  for (const book of recommendations.books) {
    lines.push(`- **${book.title}**：${book.description}`);
    lines.push(`  - 表 ${book.tables.length} 张，合计约 ${book.tableRows.toLocaleString()} 行：${book.tables.map((table) => `${table.name}（${table.rows.toLocaleString()}）`).join('、')}`);
  }
  lines.push('');
  for (const note of recommendations.notes) lines.push(`- ${note}`);
  lines.push('');
  lines.push('## 表结构关系');
  lines.push('');
  lines.push('### 建议拆库的跨库关系');
  lines.push('');
  lines.push('```mermaid');
  lines.push(overviewMmd.trimEnd());
  lines.push('```');
  lines.push('');
  lines.push('连线表示两个候选主题之间可以共享的键；实际发布时可以把这些列配置为跨知识库关联。代码表/参考表由各主题按需携带，未在概览中逐一画出。');
  lines.push('');
  lines.push('### 核心表关系图（简化）');
  lines.push('');
  lines.push('```mermaid');
  lines.push(coreMmd.trimEnd());
  lines.push('```');
  lines.push('');
  lines.push(`建议拆库关系图（可交互）见 [relationships.html](${path.basename(paths.html)})；完整 ${tables.length} 表关系图见 [relationships.mmd](${path.basename(paths.diagram)}) 和 [relationships-full.html](${path.basename(paths.fullHtml)})。`);
  lines.push('');
  lines.push('### 关系数量');
  lines.push('');
  const allEdges = tables.flatMap((table) => table.relationships);
  const high = allEdges.filter((edge) => edge.confidence === 'high' || edge.confidence === 'explicit').length;
  const medium = allEdges.filter((edge) => edge.confidence === 'medium').length;
  lines.push(`- 高置信度：${high} 条；中置信度（命名规则推断）：${medium} 条。`);
  lines.push('- 关系由表主键/唯一列及字段命名推断；图上的边仅表示“可能关联”，发布前需要用户确认。');
  lines.push('');
  lines.push('### 主要被引用表');
  lines.push('');
  lines.push('| 表 | 被引用次数 | 行数 | 领域 |');
  lines.push('| --- | ---: | ---: | --- |');
  for (const table of [...tables].sort((a, b) => (b.incoming || 0) - (a.incoming || 0)).slice(0, 15)) {
    lines.push(`| ${table.name} | ${table.incoming || 0} | ${(table.rows ?? 0).toLocaleString()} | ${table.domain} |`);
  }
  lines.push('');
  lines.push('## 表清单');
  lines.push('');
  lines.push('| 表 | 中文名称 | 行数 | 列数 | 主键 | 类型 | 领域 | 风险 | 说明 |');
  lines.push('| --- | --- | ---: | ---: | --- | --- | --- | --- | --- |');
  for (const table of tables) {
    lines.push(`| ${table.name} | ${table.title} | ${table.rows === null ? '未知' : table.rows.toLocaleString()} | ${table.columns.length} | ${table.primaryKey.join(', ') || '无'} | ${table.reference ? '参考表' : '数据表'} | ${table.domain} | ${table.risk} | ${table.description} |`);
  }
  lines.push('');
  lines.push('完整的字段名、SQL 类型、主键和样例值见 [tables.md](' + path.basename(paths.tables) + ')。');
  lines.push('');
  lines.push('## 下一步');
  lines.push('');
  lines.push('请回复希望保留的主题/表，以及：');
  lines.push('');
  lines.push('1. 只分析，不发布，还是继续发布；');
  lines.push('2. 发布到一个知识库，还是拆分为多个知识库；');
  lines.push('3. 每张表是否只发布部分行（例如每表 10 万/50 万行）或部分字段；');
  lines.push('4. 是否需要跨知识库关联（如人物 ↔ 职官、人物 ↔ 地理、人物 ↔ 文献）。');
  lines.push('');
  lines.push('插件会根据确认结果生成发布计划，并在正式创建知识库前再次展示目标知识库、表、行数和关联关系。');
  return `${lines.join('\n')}\n`;
}

function analysisHtml(fullDiagram, title) {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>${String(title).replace(/[<>&]/g, '')}</title>
<style>body{margin:24px;background:#f7f7f4;color:#222;font-family:system-ui,"Microsoft YaHei",sans-serif}pre.mermaid{background:#fff;padding:16px;border-radius:8px;overflow:auto}</style></head>
<body>
<h1>${String(title).replace(/[<>&]/g, '')}</h1>
<pre class="mermaid">
${fullDiagram.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}
</pre>
<script type="module">
import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
mermaid.initialize({ startOnLoad: true });
</script>
</body>
</html>
`;
}

function renderTablesMarkdown(analyses, title) {
  const lines = [`# ${title}：表与字段`, ''];
  for (const analysis of analyses) {
    lines.push(`数据源：${analysis.source.file}`, '');
    for (const table of analysis.tables) {
      lines.push(`## ${table.name} · ${table.title}`, '');
      lines.push(`- 说明：${table.description}`);
      lines.push(`- 行数：${table.rows === null ? '未知' : table.rows.toLocaleString()}；列数：${table.columns.length}；主键：${table.primaryKey.join(', ') || '无'}`);
      lines.push(`- 类型：${table.reference ? '参考表' : '数据表'}；领域：${table.domain}；风险：${table.risk}`);
      if (table.foreignKeys.length > 0) {
        lines.push(`- 显式外键：${table.foreignKeys.map((key) => `${key.from} → ${key.table}.${key.to || ''}`).join('、')}`);
      }
      lines.push('');
      lines.push('| 字段 | 中文名称 | 说明 | SQL 类型 | 推断 | 主键 | 非空 | 样例 |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
      for (const column of table.columns) {
        const sample = table.samples[0]?.[column.name];
        const sampleText = sample === null || sample === undefined ? '' : String(sample).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
        lines.push(`| ${column.name} | ${column.title} | ${column.description} | ${column.declaredType || ''} | ${column.family} | ${column.primaryKeyOrder > 0 ? '是' : ''} | ${column.notNull ? '是' : ''} | ${sampleText} |`);
      }
      lines.push('');
    }
  }
  return `${lines.join('\n')}\n`;
}

function buildAnalysisReport(analyses, options, paths) {
  if (analyses.length === 1) return renderMarkdown(analyses[0], options, paths);
  const sections = [];
  for (const analysis of analyses) {
    sections.push(renderMarkdown(analysis, {
      ...options,
      dataFiles: [analysis.source.file],
      reportTitle: `${options.reportTitle || '数据分析报告'}：${path.basename(analysis.source.file)}`,
    }, paths));
  }
  return sections.join('\n\n---\n\n');
}

export async function analyzeFiles({ dataFiles, requirements = '', reportTitle = '', includeTables = [], excludeTables = [], sampleRows = 5, settings, workspace }) {
  const sources = await resolveSources(dataFiles, settings);
  const analyses = [];
  for (const source of sources) {
    const analysis = await analyzeSqlite(source, { sampleRows, includeTables, excludeTables });
    analysis.recommendations = buildRecommendations(analysis);
    analyses.push(analysis);
  }
  const title = reportTitle || `数据分析报告：${path.basename(dataFiles[0])}`;
  const directory = path.join(path.resolve(workspace), '.dsh', 'ditushu', 'analysis', `${nowStamp()}-${safeName(path.basename(dataFiles[0], path.extname(dataFiles[0])))}`);
  await fs.mkdir(directory, { recursive: true });
  const allTables = analyses.flatMap((analysis) => analysis.tables);
  const allRelationships = analyses.flatMap((analysis) => analysis.tables.flatMap((table) => table.relationships.map((edge) => ({ ...edge, sourceTables: analysis.tables.map((item) => item.name) }))));
  const overviewMmd = overviewMermaid(analyses[0]);
  const fullMmd = analyses.map((analysis) => erDiagram(analysis.tables, analysis.tables.flatMap((table) => table.relationships))).join('\n');
  const paths = {
    directory,
    report: path.join(directory, 'report.md'),
    tables: path.join(directory, 'tables.md'),
    diagram: path.join(directory, 'relationships.mmd'),
    html: path.join(directory, 'relationships.html'),
    fullHtml: path.join(directory, 'relationships-full.html'),
    json: path.join(directory, 'analysis.json'),
  };
  const report = buildAnalysisReport(analyses, {
    dataFiles: dataFiles.map((file) => path.resolve(file)),
    requirements,
    reportTitle: title,
  }, paths);
  await fs.writeFile(paths.report, report, 'utf8');
  await fs.writeFile(paths.tables, renderTablesMarkdown(analyses, title), 'utf8');
  await fs.writeFile(paths.diagram, fullMmd, 'utf8');
  await fs.writeFile(paths.html, analysisHtml(overviewMmd, `${title} · 建议拆库关系`), 'utf8');
  await fs.writeFile(paths.fullHtml, analysisHtml(fullMmd, `${title} · 完整表关系`), 'utf8');
  await fs.writeFile(paths.json, `${JSON.stringify({
    title,
    generatedAt: new Date().toISOString(),
    dataFiles: dataFiles.map((file) => path.resolve(file)),
    requirements,
    analyses,
    recommendations: analyses.flatMap((analysis) => analysis.recommendations?.books || []),
  }, null, 2)}\n`, 'utf8');
  return {
    title,
    analyses,
    totalRows: analyses.reduce((sum, analysis) => sum + analysis.totalRows, 0),
    tableCount: allTables.length,
    relationshipCount: allRelationships.length,
    paths,
  };
}
