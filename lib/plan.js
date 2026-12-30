import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nowStamp } from './util.js';

export function stateRoot(config) {
  if (config?.stateDir) return path.resolve(config.stateDir);
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'ditushu');
}

function safeName(value) {
  return String(value ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'unknown';
}

export function planPath(config, bookId) {
  return path.join(stateRoot(config), 'plans', `${safeName(bookId)}.json`);
}

async function atomicWriteJson(file, value, mode = 0o600) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await fs.writeFile(file, text, { encoding: 'utf8', mode });
}

export async function savePlan(config, plan) {
  const file = planPath(config, plan.bookId);
  const updated = { ...plan, updatedAt: new Date().toISOString() };
  await atomicWriteJson(file, updated);
  return updated;
}

export async function loadPlan(config, bookId) {
  const file = planPath(config, bookId);
  try {
    const text = await fs.readFile(file, 'utf8');
    return JSON.parse(text);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`无法读取发布计划：${file}（${error.message}）`);
  }
}

export async function deletePlan(config, bookId) {
  const file = planPath(config, bookId);
  try {
    await fs.unlink(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export function reportDirectory(config, workspace) {
  if (workspace) return path.join(path.resolve(workspace), '.dsh', 'ditushu', 'reports');
  return path.join(stateRoot(config), 'reports');
}

export async function writeReport(config, report, workspace) {
  const dir = reportDirectory(config, workspace);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `ditushu-${safeName(report.bookId)}-${nowStamp()}.json`);
  await atomicWriteJson(file, report);
  return file;
}

export function uploadModeLabel(mode) {
  return mode === 'batch' ? '批量导入接口' : '单条循环录入';
}
