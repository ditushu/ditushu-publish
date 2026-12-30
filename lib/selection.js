import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveSqliteInputs } from './analyze.js';
import { stateRoot } from './plan.js';
import { InputError } from './errors.js';

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

export async function createSqliteSelection({ dataFiles, tables, limitRows = 0, settings }) {
  const requested = [...new Set((tables || []).map((item) => String(item).trim()).filter(Boolean))];
  if (requested.length === 0) throw new InputError('tables 至少要包含一个表名。');
  const sources = await resolveSqliteInputs(dataFiles, settings);
  if (sources.length !== 1) {
    throw new InputError('选择性发布目前一次只支持一个 SQLite 数据源。请传入一个 SQLite 文件或一个包含 SQLite 的 ZIP。');
  }
  const source = sources[0];
  const limit = Number.isFinite(Number(limitRows)) && Number(limitRows) > 0 ? Math.floor(Number(limitRows)) : 0;
  const sourceStat = await fs.stat(source.dbPath);
  const key = crypto.createHash('sha1')
    .update(`${source.dbPath}\u0000${sourceStat.size}\u0000${sourceStat.mtimeMs}\u0000${requested.join(',')}\u0000${limit}`)
    .digest('hex')
    .slice(0, 16);
  const directory = path.join(stateRoot(settings), 'selections');
  await fs.mkdir(directory, { recursive: true });
  const dbPath = path.join(directory, `${key}.sqlite3`);
  const exists = await fs.stat(dbPath).catch(() => null);
  const tablesOut = [];
  if (exists) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      for (const table of requested) {
        const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(table)}`).get();
        tablesOut.push({ name: table, rows: Number(row?.n || 0) });
      }
    } finally {
      db.close();
    }
    return { dataFiles: [dbPath], source, tables: tablesOut, limitRows: limit, cached: true };
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = OFF');
    db.exec('PRAGMA synchronous = OFF');
    db.exec(`ATTACH DATABASE '${source.dbPath.replace(/'/g, "''")}' AS src`);
    for (const table of requested) {
      const schema = db.prepare("SELECT sql FROM src.sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!schema?.sql) throw new InputError(`SQLite 数据库中没有表：${table}`);
      db.exec(schema.sql);
      const bounded = limit > 0 ? ` LIMIT ${limit}` : '';
      db.exec(`INSERT INTO main.${quoteIdentifier(table)} SELECT * FROM src.${quoteIdentifier(table)}${bounded}`);
      const row = db.prepare(`SELECT COUNT(*) AS n FROM main.${quoteIdentifier(table)}`).get();
      tablesOut.push({ name: table, rows: Number(row?.n || 0) });
    }
    db.exec('DETACH DATABASE src');
  } finally {
    db.close();
  }
  return { dataFiles: [dbPath], source, tables: tablesOut, limitRows: limit, cached: false };
}
