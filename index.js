import path from 'node:path';
import {
  clientFromSession,
  loadSession,
  normalizeBaseUrl,
  pageUrls,
} from './lib/client.js';
import {
  createBrowserLoginFlow,
  currentSessionStatus,
  loginWithPassword,
  logout,
  openBrowser,
} from './lib/auth.js';
import {
  cleanDatasetForPlan,
  describeSource,
  loadDataFile,
  loadDescriptionFile,
} from './lib/data.js';
import { analyzeDataset, suggestSchema } from './lib/infer.js';
import { finalizeSchema } from './lib/schema.js';
import { analyzeFiles } from './lib/analyze.js';
import { createSqliteSelection } from './lib/selection.js';
import { prepareMultiBooks } from './lib/multibook.js';
import { prepareAppendPlan } from './lib/append.js';
import { datasetFingerprint, planSummary, runUpload, writePendingSnapshot } from './lib/upload.js';
import { loadPlan, savePlan, stateRoot, uploadModeLabel, writeReport } from './lib/plan.js';
import {
  InputError,
  describeError,
  isAbortError,
} from './lib/errors.js';
import {
  LIMITS,
  deriveTitleFromDescription,
  escapeHtml,
  nowStamp,
  normalizeSummary,
  sanitizeHtml,
  summaryFromDescriptionText,
  textToHtml,
  truncateText,
} from './lib/util.js';

export const name = 'ditushu-publish';
export const inject = ['tools', 'credentials'];

const DEFAULT_BASE_URL = 'https://www.ditushu.com';
const LICENSE_VALUES = new Set([
  '',
  'CC0',
  'CC BY 4.0',
  'CC BY-SA 4.0',
  'CC BY-ND 4.0',
  'CC BY-NC 4.0',
  'CC BY-NC-SA 4.0',
  'CC BY-NC-ND 4.0',
]);

function workspaceOf(exec) {
  return exec.agent?.session?.header?.cwd || process.cwd();
}

function resolveUserPath(input, workspace) {
  if (typeof input !== 'string' || input.trim() === '') throw new InputError('文件路径不能为空。');
  const text = input.trim();
  return path.isAbsolute(text) ? path.normalize(text) : path.resolve(workspace, text);
}

function resolveFileList(input, workspace, label) {
  if (!Array.isArray(input) || input.length === 0) throw new InputError(`${label} 必须是非空的文件路径数组。`);
  const seen = new Set();
  const result = [];
  for (const item of input) {
    if (typeof item !== 'string' || item.trim() === '') throw new InputError(`${label} 中有无效的文件路径。`);
    const resolved = resolveUserPath(item, workspace);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    result.push(resolved);
  }
  return result;
}

function normalizeMode(value) {
  const mode = value === undefined || value === null || value === '' ? 'single' : String(value);
  if (mode !== 'single' && mode !== 'batch') throw new InputError('mode 只能是 single（单条循环录入）或 batch（批量导入）。');
  return mode;
}

function normalizeDedupe(value) {
  const mode = value === undefined || value === null || value === '' ? 'exact' : String(value);
  if (mode !== 'exact' && mode !== 'none') throw new InputError('dedupe 只能是 exact（去重完全相同的行）或 none。');
  return mode;
}

function normalizeConcurrency(value) {
  if (value === undefined || value === null || value === '') return 1;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new InputError('concurrency 必须是 1-8 的整数。');
  const concurrency = Math.trunc(number);
  if (concurrency < 1 || concurrency > 8) throw new InputError('concurrency 必须是 1-8 的整数。');
  return concurrency;
}

function normalizeBatchSize(value) {
  if (value === undefined || value === null || value === '') return 1000;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new InputError('batchSize 必须是 1-10000 的整数。');
  const batchSize = Math.trunc(number);
  if (batchSize < 1 || batchSize > 10_000) throw new InputError('batchSize 必须是 1-10000 的整数。');
  return batchSize;
}

function normalizeLicense(value) {
  if (value === undefined || value === null) return null;
  const license = String(value).trim();
  if (!LICENSE_VALUES.has(license)) {
    throw new InputError(`license 只能是以下值之一：${[...LICENSE_VALUES].filter(Boolean).join('、')}。`);
  }
  return license || null;
}

function normalizeTags(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new InputError('tags 必须是字符串数组。');
  return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))].slice(0, 20);
}

function normalizeMaxText(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 12000;
  return Math.min(40000, Math.max(1000, Math.trunc(number)));
}

function formatUser(user) {
  if (!user) return '';
  return `${user.username || user.email || '地图书用户'}（ID ${user.id}）`;
}

function schemaSummaryLines(schema) {
  const tables = schema.tables || [];
  let fieldCount = 0;
  for (const table of tables) fieldCount += table.fields?.length ?? 0;
  const lines = [`表结构：${tables.length} 张表，${fieldCount} 个字段。`];
  for (const table of tables) {
    const kind = table.dictionary ? '，字典表' : '';
    lines.push(`- ${table.title}（ID ${table.id}${kind}，${table.fields?.length ?? 0} 个字段）`);
  }
  return lines;
}

function formatPlanIntro(plan, session, options = {}) {
  const urls = pageUrls(session, plan.bookId);
  const lines = [];
  if (options.created) lines.push('知识库已创建。');
  lines.push(`标题：${plan.title}`);
  lines.push(`知识库 ID：${plan.bookId}`);
  lines.push(...schemaSummaryLines(plan.schema));
  const maps = plan.structure?.maps ?? [];
  if (maps.length > 0) {
    const layers = maps[0].layers?.filter((layer) => layer.type === 'geojson').length ?? 0;
    lines.push(`地图：${maps[0].title}（${layers} 个图层，已自动配置样式）`);
  }
  lines.push(`查看/编辑页面（需登录）：${urls.edit}`);
  lines.push(`公开发布后的页面：${urls.home}`);
  lines.push('提示：新知识库默认不公开，公开发布需要符合地图书平台的审核流程。');
  return lines.join('\n');
}

function formatJobHint(jobId, kindLabel) {
  return `已开始${kindLabel}任务，任务 ID：${jobId}。\n进度会显示在任务面板；完成后可用 job_output(jobId="${jobId}", wait=true) 读取结果。`;
}

function formatAnalysisSummary(result) {
  const analysis = result.analyses[0];
  const lines = ['分析完成（仅分析，未创建知识库，也未上传任何数据）。'];
  if (analysis?.source?.file) lines.push(`数据源：${analysis.source.file}`);
  lines.push(`表：${result.tableCount} 张，数据：${Number(result.totalRows).toLocaleString()} 行。`);
  if (analysis) {
    lines.push(`显式外键：${analysis.explicitForeignKeys} 个；显式约束不足以描述关系，报告中的关系为按列名、主键和命名规则推断的候选关系。`);
    lines.push(`超过 100 万行的表：${analysis.tables.filter((table) => (table.rows ?? 0) >= 1_000_000).map((table) => `${table.name}（${Number(table.rows).toLocaleString()}）`).join('、') || '无'}。`);
    const top = [...analysis.tables].sort((a, b) => (b.rows ?? 0) - (a.rows ?? 0)).slice(0, 8);
    lines.push('规模最大的表：');
    for (const table of top) lines.push(`- ${table.name}：${Number(table.rows ?? 0).toLocaleString()} 行，${table.columns.length} 列，${table.risk}`);
    const books = analysis.recommendations?.books ?? [];
    if (books.length > 0) {
      lines.push('建议选择（候选拆分，不是自动发布结果）：');
      for (const book of books) {
        lines.push(`- ${book.title}：${book.tables.length} 张表，约 ${Number(book.tableRows).toLocaleString()} 行；${book.description}`);
      }
    }
    for (const note of analysis.recommendations?.notes ?? []) lines.push(`- ${note}`);
  }
  lines.push(`报告：${result.paths.report}`);
  lines.push(`字段详情：${result.paths.tables}`);
  lines.push(`建议拆库关系图（HTML，需联网加载 Mermaid）：${result.paths.html}`);
  lines.push(`完整表关系图（Mermaid）：${result.paths.diagram}`);
  lines.push(`完整表关系图（HTML）：${result.paths.fullHtml}`);
  lines.push(`结构化分析：${result.paths.json}`);
  lines.push('下一步：请先让用户确认是只分析还是继续发布，并选择表/主题、行数限制、单库或多库，以及是否需要跨知识库关联；确认后再生成发布计划。');
  return lines.join('\n');
}

function buildUploadReport(plan, session, options = {}) {
  const summary = planSummary(plan);
  const urls = pageUrls(session, plan.bookId);
  const { status, startedAt, finishedAt, fatalError } = options;
  const transformations = Object.entries(plan.transformations ?? {}).map(([sourceId, value]) => ({
    sourceId,
    ...value,
  }));
  const cleaning = transformations.reduce((totals, item) => ({
    duplicatesRemoved: totals.duplicatesRemoved + (item.duplicatesRemoved ?? 0),
    emptyRowsRemoved: totals.emptyRowsRemoved + (item.emptyRowsRemoved ?? 0),
    emptyColumnsRemoved: totals.emptyColumnsRemoved + (item.emptyColumnsRemoved ?? 0),
  }), { duplicatesRemoved: 0, emptyRowsRemoved: 0, emptyColumnsRemoved: 0 });
  const report = {
    version: 1,
    status,
    title: plan.title,
    bookId: plan.bookId,
    book: {
      id: plan.bookId,
      title: plan.title,
      urls,
    },
    mode: plan.options?.mode === 'batch' ? 'batch' : 'single',
    modeLabel: uploadModeLabel(plan.options?.mode),
    rebuiltFromMode: plan.modeRebuiltFrom ?? null,
    rebuiltAt: plan.modeRebuiltAt ?? null,
    startedAt,
    finishedAt,
    durationMs: startedAt && finishedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) : undefined,
    totals: summary.totals,
    tables: summary.tables.map(({ errors: _errors, warningSamples: _warnings, ...rest }) => rest),
    dictionaries: summary.dictionaries,
    inputs: plan.inputs ?? null,
    transformations,
    cleaning,
    schemaNotes: plan.schemaNotes ?? [],
    schemaWarnings: plan.schemaWarnings ?? [],
    fatalError: fatalError
      ? {
          name: fatalError.name,
          code: fatalError.code,
          status: fatalError.status,
          message: describeError(fatalError),
        }
      : null,
  };
  const errors = [];
  for (const table of summary.tables) {
    for (const error of table.errors) errors.push({
      tableId: table.id,
      tableTitle: table.title,
      rowNumber: error.rowNumber,
      message: error.message,
    });
  }
  for (const dictionary of summary.dictionaries) {
    for (const error of dictionary.errors) errors.push({
      tableId: dictionary.id,
      tableTitle: dictionary.title,
      rowNumber: error.rowNumber ?? null,
      message: error.message,
    });
  }
  const warnings = [];
  for (const table of summary.tables) {
    for (const warning of table.warningSamples) warnings.push({
      tableId: table.id,
      tableTitle: table.title,
      rowNumber: warning.rowNumber,
      message: warning.message,
    });
  }
  report.errors = errors.slice(0, 1000);
  report.errorsTruncated = errors.length > 1000
    || summary.tables.some((table) => table.errorsTruncated)
    || summary.dictionaries.some((dictionary) => dictionary.errorsTruncated);
  report.warnings = warnings.slice(0, 500);
  report.warningsTruncated = warnings.length > 500 || summary.tables.some((table) => table.warningsTruncated);
  return report;
}

function formatUploadSummary(report, reportPath) {
  const totals = report.totals || {};
  const partial = (totals.uploaded ?? 0) > 0 && ((totals.failed ?? 0) > 0 || (totals.pending ?? 0) > 0);
  const heading = report.status === 'killed'
    ? '已取消'
    : partial
      ? '部分完成'
      : report.status === 'failed'
        ? '失败'
        : (totals.warnings > 0 ? '完成（有数据警告）' : '完成');
  const lines = [`地图书数据上传：${heading}`];
  lines.push(`知识库：${report.book.title}（ID ${report.book.id}）`);
  lines.push(`查看/编辑页面：${report.book.urls.edit}`);
  lines.push(`公开发布后的页面：${report.book.urls.home}`);
  lines.push(`上传方式：${report.modeLabel}。`);
  if (report.rebuiltFromMode) {
    lines.push(`主表重建：已从${report.rebuiltFromMode === 'single' ? '单条' : report.rebuiltFromMode}模式切换为批量导入，之前主表的部分记录已被覆盖。`);
  }
  lines.push(`主表记录：成功 ${totals.uploaded ?? 0}/${totals.records ?? 0}，失败 ${totals.failed ?? 0}，跳过 ${totals.skipped ?? 0}，待续传 ${totals.pending ?? 0}，数据警告 ${totals.warnings ?? 0}。`);
  if ((totals.dictionaryRecords ?? 0) > 0) {
    lines.push(`字典记录：成功 ${totals.dictionaryUploaded ?? 0}/${totals.dictionaryRecords ?? 0}，失败 ${totals.dictionaryFailed ?? 0}。`);
  }
  const cleaned = report.cleaning;
  if (cleaned && (cleaned.duplicatesRemoved > 0 || cleaned.emptyRowsRemoved > 0 || cleaned.emptyColumnsRemoved > 0)) {
    lines.push(`数据清洗：去除空行 ${cleaned.emptyRowsRemoved}、空列 ${cleaned.emptyColumnsRemoved}、完全重复行 ${cleaned.duplicatesRemoved}。`);
  }
  if (report.fatalError) {
    lines.push(`失败原因：${report.fatalError.message}`);
    if (report.fatalError.code === 'DITUSHU_SESSION_EXPIRED') {
      lines.push('重新登录后可以调用 ditushu_upload(bookId=...) 从保存的进度继续。');
    } else {
      lines.push('已经写入的记录保存在知识库中。处理失败原因后，可以再次调用 ditushu_upload(bookId=...) 从保存的进度继续；如果源数据已变化，则需要新建知识库。');
    }
  }
  if (report.errors?.length) {
    lines.push('错误示例：');
    for (const error of report.errors.slice(0, 5)) {
      const row = error.rowNumber === null || error.rowNumber === undefined ? '' : ` 第 ${error.rowNumber} 行`;
      lines.push(`- 表「${error.tableTitle}」${row}：${truncateText(error.message, 180)}`);
    }
    if (report.errorsTruncated || report.errors.length > 5) lines.push('（完整错误见错误报告。）');
  }
  if (report.warnings?.length) {
    lines.push('数据警告示例：');
    for (const warning of report.warnings.slice(0, 3)) {
      lines.push(`- 表「${warning.tableTitle}」第 ${warning.rowNumber} 行：${truncateText(warning.message, 160)}`);
    }
  }
  if (report.schemaWarnings?.length) {
    lines.push(`表结构提示：${report.schemaWarnings.slice(0, 3).join('；')}`);
  }
  const fallbackNotes = (report.tables || []).flatMap((table) => table.notes || []);
  if (fallbackNotes.length > 0) lines.push(`上传提示：${fallbackNotes.slice(0, 2).join('；')}`);
  if ((totals.pending ?? 0) > 0) {
    lines.push('还有尚未处理的记录；再次调用 ditushu_upload(bookId=...) 会从保存的进度继续。');
  }
  if ((totals.failed ?? 0) > 0) {
    lines.push('失败的行不会在下一次续传时自动重试。请打开错误报告，修正数据或原因后新建知识库重新上传。');
  }
  if (reportPath) lines.push(`错误报告：${reportPath}`);
  else if (report.reportWriteError) lines.push(`错误报告写入失败：${report.reportWriteError}`);
  return lines.join('\n');
}

function planHasProgress(plan) {
  const dictionaries = Object.values(plan.progress?.dictionaries || {});
  const tables = Object.values(plan.progress?.tables || {});
  return [...dictionaries, ...tables].some((item) => (item.done ?? 0) > 0);
}

function summarizeDataset(dataset) {
  const columns = analyzeDataset(dataset);
  return {
    id: dataset.id,
    title: dataset.title,
    ...(dataset.displayTitle ? { displayTitle: dataset.displayTitle } : {}),
    format: dataset.format,
    source: describeSource(dataset.source),
    rows: dataset.rows.length,
    originalRows: dataset.originalRows ?? dataset.rows.length,
    emptyRowsRemoved: dataset.emptyRowsRemoved ?? 0,
    emptyColumnsRemoved: dataset.emptyColumnsRemoved ?? 0,
    duplicateRows: dataset.duplicateRows ?? 0,
    geometryType: dataset.geometryType ?? null,
    notes: dataset.notes ?? [],
    columns: columns.map((column) => ({
      index: column.columnIndex,
      header: column.header,
      inferredType: column.type,
      widget: column.widget,
      distinct: column.distinct,
      nonEmpty: column.nonEmpty,
      fillRate: Number(column.fillRate.toFixed(3)),
      examples: column.examples,
      reason: column.reason || undefined,
    })),
  };
}

function formatLoginSuccess(session) {
  return [
    `已登录地图书：${formatUser(session.user)}`,
    `服务地址：${session.baseUrl}`,
    `站点地址：${session.siteUrl || session.baseUrl}`,
  ].join('\n');
}

function formatBooks(session, page, offset, limit) {
  const results = page?.results || [];
  const total = page?.count ?? results.length;
  if (results.length === 0) return `账号 ${formatUser(session.user)} 还没有创建知识库。`;
  const lines = [`账号 ${formatUser(session.user)} 的知识库（共 ${total} 个，当前显示 ${offset + 1}-${offset + results.length}）：`];
  results.forEach((book, index) => {
    const urls = pageUrls(session, book.id);
    const isPublic = book.is_public && book.is_approve;
    const state = isPublic ? '已公开' : '未公开';
    lines.push('');
    lines.push(`${offset + index + 1}. ${book.title}（ID ${book.id}）`);
    lines.push(`   ${book.table_number ?? 0} 张表 / ${book.document_number ?? 0} 条数据，${state}，更新于 ${book.update_date || book.modified || '未知'}`);
    if (book.summary) lines.push(`   简介：${book.summary}`);
    lines.push(`   查看/编辑：${urls.edit}`);
  });
  if (page?.next) lines.push('', `还有更多，可以用 offset=${offset + limit} 继续查询。`);
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const settings = {
    baseUrl: config.baseUrl || DEFAULT_BASE_URL,
    siteUrl: config.siteUrl || '',
    stateDir: config.stateDir || '',
  };

  function getJobs() {
    return ctx.get?.('jobs') ?? ctx.jobs;
  }

  function activePublishJobs(exec) {
    const jobs = getJobs();
    if (!jobs || !exec.agent?.id) return [];
    try {
      return jobs.list(exec.agent.id).filter((job) => (
        (job.status === 'running' || job.status === 'stopping')
        && typeof job.kind === 'string'
        && job.kind.startsWith('ditushu-')
      ));
    } catch {
      return [];
    }
  }

  async function runUploadOperation({ plan, client, session, signal, onProgress }) {
    const startedAt = new Date().toISOString();
    let fatalError = null;
    try {
      await runUpload({
        plan,
        client,
        signal,
        onProgress,
        save: async () => {
          await savePlan(settings, plan);
        },
      });
    } catch (error) {
      fatalError = error;
    }
    const finishedAt = new Date().toISOString();
    let status;
    if (fatalError) {
      status = isAbortError(fatalError) ? 'killed' : 'failed';
    } else {
      const summary = planSummary(plan);
      status = summary.totals.failed > 0 || summary.totals.dictionaryFailed > 0 ? 'failed' : 'completed';
    }
    const report = buildUploadReport(plan, session, {
      status,
      startedAt,
      finishedAt,
      fatalError,
    });
    delete plan.modeRebuiltFrom;
    delete plan.modeRebuiltAt;
    let reportPath = null;
    try {
      reportPath = await writeReport(settings, report, plan.workspace);
      report.reportPath = reportPath;
    } catch (error) {
      report.reportWriteError = describeError(error);
    }
    try {
      await savePlan(settings, plan);
    } catch (error) {
      report.planSaveError = describeError(error);
    }
    const summary = formatUploadSummary(report, reportPath);
    return {
      ok: status === 'completed',
      status,
      report,
      reportPath,
      summary,
      error: fatalError,
    };
  }

  async function startUploadTask({ plan, client, session, background, exec, created }) {
    const intro = formatPlanIntro(plan, session, { created });
    const jobs = getJobs();
    if (background !== false && jobs && exec.agent?.id) {
      const controller = new AbortController();
      let jobId;
      try {
        jobId = jobs.start({
          kind: 'ditushu-publish',
          label: `上传「${plan.title}」`,
          owner: exec.agent.id,
          toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
          outputLimitBytes: 24000,
          run(job) {
            const done = runUploadOperation({
              plan,
              client,
              session,
              signal: controller.signal,
              onProgress: (line) => {
                try {
                  job.updateProgress(line);
                } catch {
                  // Progress rendering must not break the upload.
                }
              },
            }).then((result) => {
              const succeeded = result.report.totals.uploaded;
              const failed = result.report.totals.failed;
              const detail = result.error
                ? describeError(result.error)
                : (succeeded > 0 && failed > 0
                  ? `部分完成：成功 ${succeeded} 条，失败 ${failed} 条`
                  : `成功 ${succeeded} 条，失败 ${failed} 条`);
              return { status: result.status, detail, result: result.summary };
            }, (error) => ({
              status: 'failed',
              detail: describeError(error),
              result: `上传失败：${describeError(error)}`,
            }));
            done.catch(() => {});
            return {
              done,
              cancel: (reason) => {
                if (!controller.signal.aborted) controller.abort(reason);
              },
            };
          },
        });
      } catch {
        jobId = undefined;
      }
      if (jobId) {
        return { jobId, intro };
      }
    }

    const result = await runUploadOperation({
      plan,
      client,
      session,
      signal: exec.signal,
      onProgress: undefined,
    });
    if (result.status === 'killed') {
      const error = new Error('上传已取消');
      error.name = 'AbortError';
      throw error;
    }
    if (!result.ok) throw new InputError(result.summary);
    return { result, intro };
  }

  async function prepareBookPlan(args, exec) {
    const workspace = workspaceOf(exec);
    const { client, session } = await clientFromSession(ctx);
    const dataFiles = resolveFileList(args.dataFiles, workspace, 'dataFiles');
    const dedupe = normalizeDedupe(args.dedupe);
    const mode = normalizeMode(args.mode);
    const concurrency = normalizeConcurrency(args.concurrency);
    const batchSize = normalizeBatchSize(args.batchSize);
    const datasets = [];
    const transformationBySource = new Map();
    for (const file of dataFiles) {
      const loaded = await loadDataFile(file);
      for (const dataset of loaded) {
        const cleaned = cleanDatasetForPlan(dataset, { dedupe });
        datasets.push(cleaned);
        if (!transformationBySource.has(dataset.id)) {
          transformationBySource.set(dataset.id, {
            title: dataset.displayTitle || dataset.title,
            rowsBefore: dataset.rows.length,
            rowsAfter: cleaned.rows.length,
            duplicatesRemoved: Math.max(0, dataset.rows.length - cleaned.rows.length),
            emptyRowsRemoved: dataset.emptyRowsRemoved ?? 0,
            emptyColumnsRemoved: dataset.emptyColumnsRemoved ?? 0,
          });
        }
      }
    }
    if (datasets.length === 0) throw new InputError('没有从数据文件中读取到任何可导入的数据表。');
    const collection = datasets.find((dataset) => dataset.collection)?.collection;

    let descriptionFileText = null;
    let descriptionFilePath = null;
    if (args.descriptionFile) {
      const resolved = resolveUserPath(args.descriptionFile, workspace);
      const description = await loadDescriptionFile(resolved);
      descriptionFileText = description.text;
      descriptionFilePath = resolved;
    } else if (!args.description) {
      const firstDocx = dataFiles.find((file) => path.extname(file).toLowerCase() === '.docx');
      if (firstDocx) {
        try {
          const description = await loadDescriptionFile(firstDocx);
          if (description.text.trim().length > 20) {
            descriptionFileText = description.text;
            descriptionFilePath = firstDocx;
          }
        } catch {
          // A data-only .docx can still publish its tables.
        }
      }
    }

    let descriptionHtml = '';
    if (typeof args.description === 'string' && args.description.trim()) {
      descriptionHtml = textToHtml(args.description);
    } else if (descriptionFileText) {
      descriptionHtml = textToHtml(descriptionFileText);
    } else if (collection?.description) {
      descriptionHtml = textToHtml(collection.description);
    }

    let title = typeof args.title === 'string' ? args.title.trim() : '';
    if (!title && descriptionFileText) title = deriveTitleFromDescription(descriptionFileText);
    if (!title && collection?.title) title = collection.title;
    if (!title) title = path.basename(dataFiles[0], path.extname(dataFiles[0]));
    if (!title) title = '未命名知识库';
    title = truncateText(title, LIMITS.bookTitle);

    let summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!summary) {
      if (descriptionFileText) summary = summaryFromDescriptionText(descriptionFileText, title);
      else if (descriptionHtml) summary = summaryFromDescriptionText(descriptionHtml, title);
      else summary = normalizeSummary(title);
    }
    summary = normalizeSummary(summary || title, LIMITS.bookSummary);
    if (!descriptionHtml && summary) descriptionHtml = `<p>${escapeHtml(summary)}</p>`;
    descriptionHtml = truncateText(sanitizeHtml(descriptionHtml), LIMITS.description);
    const license = normalizeLicense(args.license);
    const tags = normalizeTags(args.tags);
    if (tags.length === 0 && Array.isArray(collection?.tags)) tags.push(...collection.tags.slice(0, 20));

    const finalized = finalizeSchema(args.schema, datasets, {
      mapTitle: typeof args.mapTitle === 'string' && args.mapTitle.trim()
        ? args.mapTitle.trim()
        : (collection?.mapTitle || ''),
      bookTitle: title,
    });
    const usedSourceIds = [...new Set(finalized.schema.tables.filter((table) => table.sourceId).map((table) => table.sourceId))];
    const sources = {};
    const dataHashes = {};
    const transformations = {};
    for (const sourceId of usedSourceIds) {
      const dataset = datasets.find((item) => item.id === sourceId);
      if (!dataset) throw new InputError(`schema 引用的数据源 ${sourceId} 不在提供的文件中。`);
      sources[sourceId] = describeSource(dataset.source);
      dataHashes[sourceId] = datasetFingerprint(dataset);
      if (transformationBySource.has(sourceId)) transformations[sourceId] = transformationBySource.get(sourceId);
    }

    const created = await client.createBook(title);
    if (!created || !created.id) throw new InputError('地图书创建接口没有返回知识库 ID。');
    const bookId = created.id;
    const bookUpdate = {
      title,
      summary,
      description: descriptionHtml,
    };
    if (license) bookUpdate.license = license;
    if (tags.length > 0) bookUpdate.tags = tags;

    try {
      await client.updateBook(bookId, bookUpdate);
      await client.updateStructure(bookId, finalized.structure);
    } catch (error) {
      const urls = pageUrls(session, bookId);
      throw new InputError(`知识库已创建（ID ${bookId}），但写入介绍或表结构失败：${describeError(error)}。你可以打开 ${urls.edit} 查看；请勿重复创建，先检查后再决定是否手动删除。`);
    }

    const plan = {
      version: 1,
      bookId,
      title,
      summary,
      description: descriptionHtml,
      license: license || '',
      tags,
      userId: session.user.id,
      workspace,
      baseUrl: session.baseUrl,
      siteUrl: session.siteUrl,
      schema: finalized.schema,
      structure: finalized.structure,
      sources,
      dataHashes,
      transformations,
      options: { dedupe, mode, concurrency, batchSize },
      progress: { dictionaries: {}, tables: {} },
      schemaNotes: finalized.notes,
      schemaWarnings: finalized.warnings,
      inputs: {
        dataFiles,
        descriptionFile: descriptionFilePath,
        extractedDescription: Boolean(descriptionFileText),
        license,
        tags,
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const saved = await savePlan(settings, plan);
    return { plan: saved, finalized, session, client, workspace };
  }

  function formatMultiIntro(result, created = true) {
    const lines = [created ? `已创建 ${result.books.length} 个知识库并建立 ${result.relations.length} 条跨知识库关联。` : `多知识库发布：${result.books.length} 个知识库，${result.relations.length} 条跨知识库关联。`];
    for (const item of result.books) {
      const urls = pageUrls(result.session, item.id);
      lines.push(`- ${item.book.title}（ID ${item.id}）`);
      lines.push(`  - 编辑：${urls.edit}`);
      lines.push(`  - 发布后：${urls.home}`);
      lines.push(`  - 表：${item.book.tables.map((table) => table.name).join('、')}`);
    }
    if (result.relations.length > 0) {
      lines.push('跨知识库关联：');
      for (const relation of result.relations) {
        lines.push(`- ${relation.fromBook}.${relation.fromTable}.${relation.fromColumn} → ${relation.toBook}.${relation.toTable}.${relation.toColumn}`);
      }
    }
    lines.push(`关联组：${result.groupId}`);
    return lines.join('\n');
  }

  function multiUploadSummary(result, operations) {
    const lines = [formatMultiIntro(result, false)];
    lines.push('上传结果：');
    for (const operation of operations) {
      lines.push(`- ${operation.title}（ID ${operation.bookId}）：${operation.status}，${operation.summary.split('\n')[0]}`);
    }
    return lines.join('\n');
  }

  async function startMultiUploadTask({ result, background, exec }) {
    const jobs = getJobs();
    const executeAll = async (signal, onProgress) => {
      const operations = [];
      let fatal = null;
      for (const item of result.plans) {
        const plan = item.plan;
        onProgress?.(`开始上传「${plan.title}」（ID ${plan.bookId}）`);
        const operation = await runUploadOperation({
          plan,
          client: result.client,
          session: result.session,
          signal,
          onProgress: (line) => onProgress?.(`[${plan.title}] ${line}`),
        });
        operations.push({
          title: plan.title,
          bookId: plan.bookId,
          status: operation.status,
          summary: operation.summary,
          reportPath: operation.reportPath,
        });
        if (!operation.ok) {
          fatal = operation.error || new Error(operation.report?.fatalError || '上传未完成');
          break;
        }
      }
      return { ok: !fatal, fatal, operations };
    };

    if (background !== false && jobs && exec.agent?.id) {
      const controller = new AbortController();
      let jobId;
      try {
        jobId = jobs.start({
          kind: 'ditushu-publish-multi',
          label: `上传 ${result.plans.length} 个知识库`,
          owner: exec.agent.id,
          toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
          outputLimitBytes: 24000,
          run(job) {
            const done = executeAll(controller.signal, (line) => {
              try { job.updateProgress(line); } catch { /* progress must not break upload */ }
            }).then((outcome) => ({
              status: outcome.ok ? 'completed' : 'failed',
              detail: outcome.ok ? `${outcome.operations.length} 个知识库上传完成` : describeError(outcome.fatal),
              result: multiUploadSummary(result, outcome.operations),
            })).catch((error) => ({
              status: 'failed',
              detail: describeError(error),
              result: `多知识库上传失败：${describeError(error)}`,
            }));
            done.catch(() => {});
            return {
              done,
              cancel: (reason) => {
                if (!controller.signal.aborted) controller.abort(reason);
              },
            };
          },
        });
      } catch {
        jobId = undefined;
      }
      if (jobId) {
        return {
          jobId,
          text: `${formatMultiIntro(result, true)}\n\n已开始按依赖顺序上传 ${result.plans.length} 个知识库，任务 ID：${jobId}。`,
        };
      }
    }

    const outcome = await executeAll(undefined, undefined);
    if (!outcome.ok) {
      return { jobId: null, text: `${multiUploadSummary(result, outcome.operations)}\n上传失败：${describeError(outcome.fatal)}` };
    }
    return { jobId: null, text: multiUploadSummary(result, outcome.operations) };
  }

  async function uploadPreflight(args, exec) {
    const { client, session } = await clientFromSession(ctx);
    const plan = await loadPlan(settings, String(args.bookId));
    if (!plan) throw new InputError(`没有找到知识库 ${args.bookId} 的发布计划。请先使用 ditushu_create_book 或 ditushu_publish 创建知识库。`);
    if (normalizeBaseUrl(plan.baseUrl) !== normalizeBaseUrl(session.baseUrl)) {
      throw new InputError('当前登录的站点与创建知识库时的站点不一致，请重新登录对应站点或重新创建发布计划。');
    }
    if (plan.userId !== undefined && Number(plan.userId) !== Number(session.user.id)) {
      throw new InputError('当前登录账号与创建该知识库的账号不一致，不能在另一个账号下上传这份数据。');
    }
    const requestedMode = args.mode ? normalizeMode(args.mode) : normalizeMode(plan.options?.mode);
    const requestedConcurrency = args.concurrency === undefined || args.concurrency === null || args.concurrency === ''
      ? normalizeConcurrency(plan.options?.concurrency)
      : normalizeConcurrency(args.concurrency);
    const requestedBatchSize = args.batchSize === undefined || args.batchSize === null || args.batchSize === ''
      ? normalizeBatchSize(plan.options?.batchSize)
      : normalizeBatchSize(args.batchSize);
    const switchingMode = Boolean(plan.options?.mode && plan.options.mode !== requestedMode && planHasProgress(plan));
    if (switchingMode && !(args.forceMode === true && requestedMode === 'batch')) {
      throw new InputError('已有上传进度，不能切换上传方式；请继续使用原来的 mode。如果单条模式太慢，可以使用 mode=batch 和 forceMode=true 重建主表。');
    }
    if (!plan.options) plan.options = { mode: requestedMode, dedupe: 'exact', concurrency: requestedConcurrency, batchSize: requestedBatchSize };
    if (switchingMode) {
      // Batch import replaces the complete main table (cover=true). Reset only
      // the source-table progress so dictionary tables are not rebuilt.
      plan.progress = plan.progress || {};
      plan.progress.tables = {};
      plan.modeRebuiltFrom = plan.options.mode;
      plan.modeRebuiltAt = new Date().toISOString();
    }
    let changed = false;
    if (plan.options.mode !== requestedMode) {
      plan.options.mode = requestedMode;
      changed = true;
    }
    if (plan.options.concurrency !== requestedConcurrency) {
      plan.options.concurrency = requestedConcurrency;
      changed = true;
    }
    if (plan.options.batchSize !== requestedBatchSize) {
      plan.options.batchSize = requestedBatchSize;
      changed = true;
    }
    if (changed) await savePlan(settings, plan);
    await client.getBook(plan.bookId);
    return { plan, client, session, mode: requestedMode, concurrency: requestedConcurrency, batchSize: requestedBatchSize, workspace: plan.workspace || workspaceOf(exec) };
  }

  function formatUploadStart(plan, session, result, created) {
    const intro = formatPlanIntro(plan, session, { created });
    if (result.jobId) {
      return [
        intro,
        '',
        formatJobHint(result.jobId, `上传「${plan.title}」的`),
      ].join('\n');
    }
    return [intro, '', result.result?.summary ?? result.summary ?? '上传完成。'].join('\n');
  }

  async function listBooks(args) {
    const { client, session } = await clientFromSession(ctx);
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
    const offset = Math.max(0, Number(args.offset) || 0);
    const page = await client.listOwnerBooks(session.user.id, offset, limit);
    for (const book of page?.results || []) {
      if (Number(book.table_number) > 0 && Number(book.document_number) > 0) continue;
      try {
        const detail = await client.getBook(book.id);
        const tables = detail?.structure?.tables || [];
        book.table_number = tables.length;
        book.document_number = tables.reduce((sum, table) => sum + (Number(table.statistics?.document_count) || 0), 0);
        if (!book.update_date && detail.update_date) book.update_date = detail.update_date;
      } catch {
        // The list endpoint may lag behind; keep its values if the detail read fails.
      }
    }
    return formatBooks(session, page, offset, limit);
  }

  async function inspectFiles(args, exec) {
    const workspace = workspaceOf(exec);
    const dataFiles = Array.isArray(args.files) ? resolveFileList(args.files, workspace, 'files') : [];
    const descriptionFiles = Array.isArray(args.descriptionFiles) ? resolveFileList(args.descriptionFiles, workspace, 'descriptionFiles') : [];
    if (dataFiles.length === 0 && descriptionFiles.length === 0) throw new InputError('至少提供一个数据文件或说明文件。');
    const maxTextChars = normalizeMaxText(args.maxTextChars);
    const output = {
      files: [],
      descriptions: [],
      suggestedSchema: null,
      schemaNotes: [],
      schemaWarnings: [],
      errors: [],
    };
    const datasets = [];
    for (const file of dataFiles) {
      try {
        const loaded = await loadDataFile(file);
        const summaries = loaded.map(summarizeDataset);
        output.files.push({ file, datasets: summaries });
        datasets.push(...loaded);
      } catch (error) {
        output.errors.push({ file, kind: 'data', message: describeError(error) });
      }
    }
    for (const file of descriptionFiles) {
      try {
        if (path.extname(file).toLowerCase() !== '.docx' && path.extname(file).toLowerCase() !== '.txt'
          && path.extname(file).toLowerCase() !== '.md' && path.extname(file).toLowerCase() !== '.markdown'
          && path.extname(file).toLowerCase() !== '.html' && path.extname(file).toLowerCase() !== '.htm') {
          throw new InputError('说明文件只支持 .docx、.txt、.md、.markdown、.html。');
        }
        const description = await loadDescriptionFile(file);
        output.descriptions.push({
          file,
          format: description.format,
          text: truncateText(description.text, maxTextChars),
          suggestedTitle: deriveTitleFromDescription(description.text),
          suggestedSummary: summaryFromDescriptionText(description.text),
        });
      } catch (error) {
        output.errors.push({ file, kind: 'description', message: describeError(error) });
      }
    }
    if (datasets.length > 0 && args.suggest !== false) {
      try {
        const rawSchema = suggestSchema(datasets);
        const finalized = finalizeSchema(rawSchema, datasets, {});
        output.suggestedSchema = finalized.schema;
        output.schemaNotes = finalized.notes;
        output.schemaWarnings = finalized.warnings;
      } catch (error) {
        output.errors.push({ kind: 'schema', message: describeError(error) });
      }
    }
    if (output.files.length === 0 && output.descriptions.length === 0) {
      throw new InputError(`没有可读取的输入文件。${output.errors.map((error) => error.message).join('；')}`);
    }
    return JSON.stringify(output, null, 2);
  }

  function ensureArgs(args) {
    if (!args || typeof args !== 'object') throw new InputError('工具参数必须是一个对象。');
    return args;
  }

  const loginTool = {
    name: 'ditushu_login',
    description: '登录或检查地图书知识库账号。action=login 时，method=browser（推荐）会启动一个仅本机可访问的一次性登录页并自动打开浏览器；有后台任务服务时，browser 方式会异步启动 ditushu-login 任务，返回登录地址和任务 ID，必须用 job_output 等待登录完成后再发布。method=password 直接使用邮箱/手机号和密码登录，适合无图形环境或脚本。登录只保存会话 cookie、账号 ID/邮箱和站点地址，不保存密码；password 会作为工具参数进入本次 DSH 会话记录。如果已经登录且未指定 force，会直接复用当前账号。action=status 检查登录状态，action=logout 清除本地登录会话；有地图书后台任务运行时不会允许退出。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['login', 'status', 'logout'],
          description: 'login（默认）、status 或 logout。',
        },
        method: {
          type: 'string',
          enum: ['browser', 'password'],
          description: '登录方式。browser（默认）打开本机一次性登录页；password 直接登录。',
        },
        email: {
          type: 'string',
          description: '地图书登录邮箱或手机号，仅 method=password 时使用。',
        },
        password: {
          type: 'string',
          description: '地图书密码，仅 method=password 时使用。密码不会保存到凭据存储，但会作为工具参数进入本次 DSH 会话记录；交互场景请优先使用 browser 方式。',
        },
        baseUrl: {
          type: 'string',
          description: '登录站点地址，默认使用插件配置（生产为 https://www.ditushu.com）。开发测试时可用 http://dev.ditushu.com:8000 或 http://localhost:8000。',
        },
        siteUrl: {
          type: 'string',
          description: '生成查看页面链接时使用的前端站点地址；不填时使用 baseUrl 或插件配置。',
        },
        timeoutMs: {
          type: 'integer',
          description: '浏览器登录等待时间，30000-900000 毫秒，默认 180000。',
        },
        openBrowser: {
          type: 'boolean',
          description: '浏览器登录时是否自动打开浏览器，默认 true。插件只会发起打开浏览器的请求；后台登录任务始终返回可直接打开的登录地址。',
        },
        force: {
          type: 'boolean',
          description: '浏览器登录时忽略已有登录态，强制重新登录（用于切换账号）。',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      const action = args.action || 'login';
      if (!['login', 'status', 'logout'].includes(action)) throw new InputError('action 只能是 login、status 或 logout。');
      if (action === 'status') {
        const status = await currentSessionStatus(ctx);
        if (!status.loggedIn) {
          if (status.expired) return `地图书登录已失效：${status.error || '请重新登录。'}\n请调用 ditushu_login 重新登录。`;
          return '还没有登录地图书。请先调用 ditushu_login。';
        }
        return formatLoginSuccess(status.session);
      }
      if (action === 'logout') {
        const active = activePublishJobs(exec);
        if (active.length > 0) {
          throw new InputError('还有地图书后台任务正在运行，退出登录会使这些任务因会话失效而失败。请等待任务结束后再退出。');
        }
        await logout(ctx);
        return '已退出地图书登录，并删除本机保存的会话 cookie。';
      }

      const method = args.method || 'browser';
      if (!['browser', 'password'].includes(method)) throw new InputError('method 只能是 browser 或 password。');
      const baseUrl = normalizeBaseUrl(args.baseUrl || settings.baseUrl);
      const siteUrl = args.siteUrl || (baseUrl === normalizeBaseUrl(settings.baseUrl) ? settings.siteUrl : baseUrl);
      if (method === 'password') {
        const session = await loginWithPassword(ctx, {
          email: args.email,
          password: args.password,
          baseUrl,
          siteUrl,
          config: settings,
        });
        return `${formatLoginSuccess(session)}\n登录状态已保存，可以继续调用 ditushu_books、ditushu_inspect 或 ditushu_publish。`;
      }

      const current = await currentSessionStatus(ctx);
      if (!args.force && current.loggedIn && normalizeBaseUrl(current.session.baseUrl) === baseUrl) {
        return formatLoginSuccess(current.session);
      }

      const flow = await createBrowserLoginFlow(ctx, {
        baseUrl,
        siteUrl,
        config: settings,
        timeoutMs: args.timeoutMs,
      });
      const opened = args.openBrowser === false ? false : openBrowser(flow.url);
      const jobs = getJobs();
      if (jobs && exec.agent?.id) {
        let jobId;
        try {
          const controller = new AbortController();
          jobId = jobs.start({
            kind: 'ditushu-login',
            label: '登录地图书',
            owner: exec.agent.id,
            toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
            outputLimitBytes: 6000,
            run(job) {
              const done = flow.wait(controller.signal).then((session) => ({
                status: 'completed',
                detail: `已登录 ${session.user.username || session.user.email || session.user.id}`,
                result: `${formatLoginSuccess(session)}\n登录状态已保存，可以继续发布数据。`,
              }), (error) => ({
                status: isAbortError(error) ? 'killed' : 'failed',
                detail: describeError(error),
                result: isAbortError(error) ? '登录已取消。' : `登录失败：${describeError(error)}`,
              }));
              done.catch(() => {});
              return {
                done,
                cancel: (reason) => {
                  if (!controller.signal.aborted) controller.abort(reason);
                },
              };
            },
          });
        } catch {
          jobId = undefined;
        }
        if (jobId) {
          return [
            opened ? '已发起打开地图书登录页面。' : '请手动打开下面的地图书登录地址。',
            `登录地址：${flow.url}`,
            `登录页面将在约 ${Math.ceil(flow.timeoutMs / 60000)} 分钟后失效。`,
            formatJobHint(jobId, '浏览器登录的'),
            '登录页面只监听本机；如果浏览器与 DSH 不在同一台电脑，请在运行 DSH 的电脑上打开该地址，或改用 method=password。',
          ].join('\n');
        }
      }

      if (args.openBrowser === false) {
        await flow.close();
        throw new InputError('当前环境没有后台任务服务，无法在关闭自动打开浏览器时等待登录。请把 openBrowser 设为 true，或改用 method=password。');
      }
      try {
        const session = await flow.wait(exec.signal);
        return `${formatLoginSuccess(session)}\n登录状态已保存，可以继续调用 ditushu_books、ditushu_inspect 或 ditushu_publish。`;
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw error;
      }
    },
  };

  const booksTool = {
    name: 'ditushu_books',
    description: '列出当前地图书账号已经创建的知识库（包括尚未公开发布的），包含 ID、标题、表数、记录数、公开状态、更新时间和查看/编辑链接。',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: '返回数量，1-50，默认 20。',
        },
        offset: {
          type: 'integer',
          description: '分页偏移，默认 0。',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs) {
      return listBooks(ensureArgs(rawArgs));
    },
  };

  const analyzeTool = {
    name: 'ditushu_analyze',
    description: '仅分析、不创建也不上传知识库。适合大型 SQLite 数据库或 ZIP 中的 SQLite（例如 CBDB）。生成 Markdown 数据分析报告、Mermaid 表结构关系图、可交互 HTML 和结构化 JSON，包含表规模、主键、字段、候选关系、规模风险以及按主题/单库或多库的候选发布拆分。不会修改数据，也不会调用地图书创建接口。',
    parameters: {
      type: 'object',
      properties: {
        dataFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'SQLite 文件（.sqlite/.sqlite3/.db）或包含 SQLite 的 ZIP，至少一个。',
        },
        requirements: {
          type: 'string',
          description: '用户提出的关注点或发布建议，例如“只关心人物、地理和职官”。会写入报告，并帮助后续选择。',
        },
        reportTitle: {
          type: 'string',
          description: '数据分析报告标题。',
        },
        includeTables: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，只分析匹配的表名模式（精确名、* 或 ? 通配）；支持多个模式。',
        },
        excludeTables: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，排除匹配的表名模式。',
        },
        sampleRows: {
          type: 'integer',
          minimum: 0,
          maximum: 20,
          description: '每张表抽样返回的行数，默认 5。只用于分析，不会上传样例。',
        },
      },
      required: ['dataFiles'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      const workspace = workspaceOf(exec);
      const dataFiles = resolveFileList(args.dataFiles, workspace, 'dataFiles');
      const result = await analyzeFiles({
        dataFiles,
        requirements: typeof args.requirements === 'string' ? args.requirements.trim() : '',
        reportTitle: typeof args.reportTitle === 'string' ? args.reportTitle.trim() : '',
        includeTables: Array.isArray(args.includeTables) ? args.includeTables.map(String) : [],
        excludeTables: Array.isArray(args.excludeTables) ? args.excludeTables.map(String) : [],
        sampleRows: args.sampleRows,
        settings,
        workspace,
      });
      return formatAnalysisSummary(result);
    },
  };

  const inspectTool = {
    name: 'ditushu_inspect',
    description: '读取本地数据文件并返回结构分析：表头、行数、字段类型推断、样例值、空行/空列、完全重复行、几何类型，以及可直接用于 ditushu_create_book 或 ditushu_publish 的 suggestedSchema。支持 .xlsx、.xls、.csv、.json、.geojson、.shp（及同名 .dbf/.shx/.prj）、包含 Shapefile 的 .zip（可含多个图层及同名 .dbf/.prj/.cpg）、SQLite .db/.sqlite/.sqlite3、Word .docx 中的表格、地图书编辑器 .ageeye 工程。Shapefile 会按 .prj 自动转换到 WGS84。descriptionFiles 可同时提取 .docx/.txt/.md/.markdown/.html/.htm 的说明文字。此工具不会创建知识库，也不会上传数据。',
    parameters: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '数据文件路径。',
        },
        descriptionFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '可选的介绍文件路径（.docx/.txt/.md/.markdown/.html/.htm）。',
        },
        maxTextChars: {
          type: 'integer',
          description: '每个说明文件最多返回的字符数，1000-40000，默认 12000。',
        },
        suggest: {
          type: 'boolean',
          description: '是否生成 schema 建议，默认 true。',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      return inspectFiles(ensureArgs(rawArgs), exec);
    },
  };

  const createBookTool = {
    name: 'ditushu_create_book',
    description: '根据本地数据文件和可选 schema 创建新的地图书知识库，写入标题、简介、详细介绍和表结构。schema 省略时由插件自动分析。数据包含地理字段时，会同时创建地图，并按图层层级、几何类型、要素数量和规模自动配置 maptalks 样式及缩放可见性。此工具不会上传记录，创建后会保存发布计划；请接着调用 ditushu_upload(bookId=...) 上传，或直接用 ditushu_publish 一步完成。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '知识库标题；省略时从介绍文件首行或数据文件名推导。' },
        summary: { type: 'string', description: '一句话简介，最多 64 个字符；省略时从介绍中提取。' },
        description: { type: 'string', description: '知识库详细介绍，可以是纯文本或 HTML；提供 descriptionFile 时可省略。' },
        descriptionFile: { type: 'string', description: '介绍文件路径（.docx/.txt/.md/.markdown/.html/.htm），插件会自动转为介绍。' },
        license: { type: 'string', enum: ['CC0', 'CC BY 4.0', 'CC BY-SA 4.0', 'CC BY-ND 4.0', 'CC BY-NC 4.0', 'CC BY-NC-SA 4.0', 'CC BY-NC-ND 4.0'], description: '共享许可协议；不设置时留空。' },
        tags: { type: 'array', items: { type: 'string' }, description: '知识库标签。' },
        mapTitle: { type: 'string', description: '地图标题；省略时使用知识库标题加“地图”。仅在数据包含地理字段时生效。' },
        dataFiles: { type: 'array', items: { type: 'string' }, description: '数据文件路径，至少一个。支持 Excel、CSV、JSON、GeoJSON、Shapefile、SQLite、Word、地图书编辑器 .ageeye 工程和包含 Shapefile/SQLite 的 ZIP。' },
        schema: {
          type: 'object',
          additionalProperties: true,
          description: '可选表结构定义，格式为 {tables:[{id,title,sourceId,titleField,fields:[{id,title,type,sourceColumn,table,...}]}]}。通常直接使用 ditushu_inspect 返回的 suggestedSchema；省略时自动分析。',
        },
        dedupe: { type: 'string', enum: ['exact', 'none'], description: '上传前去重模式：exact 删除完全相同的行（默认）；none 不去重。' },
        mode: { type: 'string', enum: ['single', 'batch'], description: '上传方式：single 单条循环录入（默认）；batch 分批批量导入（默认每批 1000 条）。' },
        concurrency: { type: 'integer', minimum: 1, maximum: 8, description: '单条模式下同时写入的记录数，1-8，默认 1。数据量大且服务器允许时可提高；不改变逐条结果和异常处理。' },
        batchSize: { type: 'integer', minimum: 1, maximum: 10000, description: 'batch 模式每次批量导入的记录数，默认 1000。' },
      },
      required: ['dataFiles'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      if (!Array.isArray(args.dataFiles)) throw new InputError('dataFiles 必须是文件路径数组。');
      const prepared = await prepareBookPlan(args, exec);
      const intro = formatPlanIntro(prepared.plan, prepared.session, { created: true });
      return [
        intro,
        '',
        `计划上传方式：${uploadModeLabel(prepared.plan.options.mode)}；去重方式：${prepared.plan.options.dedupe === 'exact' ? '删除完全相同的行' : '不去重'}。`,
        `下一步：调用 ditushu_upload(bookId="${prepared.plan.bookId}") 上传数据。`,
      ].join('\n');
    },
  };

  const uploadTool = {
    name: 'ditushu_upload',
    description: '把已保存发布计划中的数据上传到对应知识库。默认逐条调用创建记录接口（优先模式，可定位每一条失败的原因和行号）；mode=batch 使用平台批量导入接口，默认按 batchSize=1000 分块：第一块覆盖初始化，之后逐块追加，适合百万行数据避开单次请求超时。批量失败时会自动回退为逐条录入。单条模式可用 concurrency（1-8）提高吞吐。支持中断后从已保存进度继续。默认作为后台任务运行；用 job_output 等待并读取结果。已有进度时默认不能切换上传方式；可使用 mode=batch 且 forceMode=true 重建主表。',
    parameters: {
      type: 'object',
      properties: {
        bookId: { type: 'string', description: 'ditushu_create_book 或 ditushu_publish 返回的知识库 ID。' },
        mode: { type: 'string', enum: ['single', 'batch'], description: '覆盖计划中的上传方式；batch 使用平台批量导入接口并按 batchSize 分块追加。已有上传进度时默认不能切换，除非用 forceMode=true 切到 batch。' },
        forceMode: { type: 'boolean', description: '已有进度时，允许从单条模式切换到 batch 并重建主表；会重置主表进度并替换主表已上传记录，字典表进度保留。默认 false。' },
        concurrency: { type: 'integer', minimum: 1, maximum: 8, description: '单条模式下同时写入的记录数，1-8，默认沿用计划或 1。可以在有进度时调整；不改变逐条结果和异常处理。' },
        batchSize: { type: 'integer', minimum: 1, maximum: 10000, description: 'batch 模式每次批量导入的最大记录数，默认 1000。第一块使用覆盖导入，后续块追加；块失败时回退为逐条录入。' },
        background: { type: 'boolean', description: '是否作为后台任务运行，默认 true。设为 false 时在当前工具调用中等待上传完成。' },
      },
      required: ['bookId'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      if (args.bookId === undefined || args.bookId === null || String(args.bookId).trim() === '') throw new InputError('bookId 不能为空。');
      const { plan, client, session } = await uploadPreflight(args, exec);
      const result = await startUploadTask({
        plan,
        client,
        session,
        background: args.background !== false,
        exec,
        created: false,
      });
      return formatUploadStart(plan, session, result, false);
    },
  };

  const publishMultiTool = {
    name: 'ditushu_publish_multi',
    description: '把 SQLite / ZIP 中选择的表拆分发布到多个知识库，并配置跨知识库关联。每个知识库可指定标题、介绍、标签、表、字段子集和每表行数上限；relations 指定源表的引用列和目标表的主键列。目标表会以该主键列作为文档键（idField）上传，源表使用不带字典映射的跨库 foreign 字段。目标知识库先上传、引用它的知识库后上传，后台任务按依赖顺序执行。适合把 CBDB 拆成人物、地理、职官、文献等相互关联的知识库。',
    parameters: {
      type: 'object',
      properties: {
        dataFiles: { type: 'array', items: { type: 'string' }, description: '一个 SQLite 文件，或一个包含 SQLite 的 ZIP。' },
        books: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', description: '知识库别名，relations 用它引用本库；省略时自动生成 book1、book2。' },
              title: { type: 'string', description: '知识库标题。' },
              summary: { type: 'string', description: '一句话简介。' },
              description: { type: 'string', description: '知识库详细介绍。' },
              license: { type: 'string', description: '共享许可协议。' },
              tags: { type: 'array', items: { type: 'string' }, description: '标签。' },
              mapTitle: { type: 'string', description: '地图标题；仅包含地理字段时生效。' },
              tables: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'SQLite 表名。' },
                    fields: { type: 'array', items: { type: 'string' }, description: '可选，只选择这些来源列（主键、标题和关联列会自动补齐）。' },
                    limitRows: { type: 'integer', minimum: 0, description: '可选，本表最多取多少行；0 或省略表示不限制。' },
                    idField: { type: 'string', description: '可选，作为目标表文档键（_id）的来源列；跨库关联的目标表会自动使用 toColumn。' },
                  },
                  required: ['name'],
                  additionalProperties: false,
                },
              },
            },
            required: ['title', 'tables'],
            additionalProperties: false,
          },
        },
        relations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              fromBook: { type: 'string' },
              fromTable: { type: 'string' },
              fromColumn: { type: 'string' },
              toBook: { type: 'string' },
              toTable: { type: 'string' },
              toColumn: { type: 'string' },
            },
            required: ['fromBook', 'fromTable', 'fromColumn', 'toBook', 'toTable', 'toColumn'],
            additionalProperties: false,
          },
        },
        mode: { type: 'string', enum: ['single', 'batch'], description: '主表上传方式；目标表有 idField 时始终逐条写入以保证文档键。' },
        batchSize: { type: 'integer', minimum: 1, maximum: 10000, description: 'batch 模式的每批记录数，默认 1000。' },
        concurrency: { type: 'integer', minimum: 1, maximum: 8, description: '逐条模式或字典表的并发数。' },
        dedupe: { type: 'string', enum: ['exact', 'none'], description: '去重方式，默认 exact。' },
        background: { type: 'boolean', description: '是否作为后台任务上传，默认 true。' },
      },
      required: ['dataFiles', 'books', 'relations'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      const workspace = workspaceOf(exec);
      const dataFiles = resolveFileList(args.dataFiles, workspace, 'dataFiles');
      const { client, session } = await clientFromSession(ctx);
      const prepared = await prepareMultiBooks({
        args: { ...args, dataFiles },
        client,
        settings,
        workspace,
        session,
      });
      const upload = await startMultiUploadTask({
        result: prepared,
        background: args.background !== false,
        exec,
      });
      return upload.text;
    },
  };

  const addToBookTool = {
    name: 'ditushu_add_to_book',
    description: '把新的数据表追加发布到已经由插件创建并保存发布计划的知识库中。保留原表、原记录和原计划进度，自动合并新表结构、地图图层和样式；如果新数据与旧数据属于同一主题，会重新计算地图范围并应用主题配色。可同时更新知识库标题、简介、介绍和标签。默认把新增表的上传放进后台任务；已有表已完成的上传不会重复。适合“把县级数据加到已有省市知识库”这类场景。',
    parameters: {
      type: 'object',
      properties: {
        bookId: { type: 'string', description: '要追加数据的已有知识库 ID（必须由插件创建并保留发布计划）。' },
        dataFiles: { type: 'array', items: { type: 'string' }, description: '要追加的新数据文件，至少一个。' },
        title: { type: 'string', description: '可选，同时更新知识库标题。' },
        summary: { type: 'string', description: '可选，同时更新知识库简介。' },
        description: { type: 'string', description: '可选，同时更新知识库详细介绍。' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选，替换知识库标签。' },
        mapTitle: { type: 'string', description: '可选，更新地图标题。' },
        schema: { type: 'object', additionalProperties: true, description: '可选，仅针对新数据表的 schema；省略时自动分析。' },
        mode: { type: 'string', enum: ['single', 'batch'], description: '新表上传方式；不会重复上传已完成表。' },
        batchSize: { type: 'integer', minimum: 1, maximum: 10000, description: 'batch 模式每批记录数。' },
        concurrency: { type: 'integer', minimum: 1, maximum: 8, description: '单条模式并发数。' },
        background: { type: 'boolean', description: '是否把新增表上传作为后台任务运行，默认 true。' },
      },
      required: ['bookId', 'dataFiles'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      const workspace = workspaceOf(exec);
      const dataFiles = resolveFileList(args.dataFiles, workspace, 'dataFiles');
      const { client, session } = await clientFromSession(ctx);
      const prepared = await prepareAppendPlan({
        args: { ...args, dataFiles },
        client,
        session,
        settings,
        workspace,
      });
      const result = await startUploadTask({
        plan: prepared.plan,
        client: prepared.client,
        session: prepared.session,
        background: args.background !== false,
        exec,
        created: false,
      });
      const added = prepared.addedTables.map((table) => `${table.title}（${table.id}，${table.rows.toLocaleString()} 行）`).join('、');
      return [
        `已向知识库「${prepared.plan.title}」（ID ${prepared.plan.bookId}）追加 ${prepared.addedTables.length} 张表。`,
        `新增表：${added}`,
        formatUploadStart(prepared.plan, prepared.session, result, false),
      ].join('\n');
    },
  };

  const publishSelectionTool = {
    name: 'ditushu_publish_selection',
    description: '从 SQLite 数据库或包含 SQLite 的 ZIP 中选择指定表发布到一个知识库。会先创建一个只包含所选表的本地 SQLite 子集，再沿用自动表结构、字典表、并发单条上传和后台任务流程；可限制每张表的行数。适合根据 ditushu_analyze 的报告只发布一个主题。需要拆分多个知识库并建立跨库关联时，使用 ditushu_publish_multi。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '知识库标题；省略时使用原数据文件名加“选择性发布”。' },
        summary: { type: 'string', description: '一句话简介，最多 64 个字符。' },
        description: { type: 'string', description: '知识库详细介绍；省略时根据选择的表生成。' },
        descriptionFile: { type: 'string', description: '介绍文件路径（.docx/.txt/.md/.markdown/.html/.htm）。' },
        license: { type: 'string', enum: ['CC0', 'CC BY 4.0', 'CC BY-SA 4.0', 'CC BY-ND 4.0', 'CC BY-NC 4.0', 'CC BY-NC-SA 4.0', 'CC BY-NC-ND 4.0'], description: '共享许可协议；不设置时留空。' },
        tags: { type: 'array', items: { type: 'string' }, description: '知识库标签。' },
        mapTitle: { type: 'string', description: '地图标题；省略时使用知识库标题加“地图”。仅在数据包含地理字段时生效。' },
        dataFiles: { type: 'array', items: { type: 'string' }, description: '一个 SQLite 文件，或一个包含 SQLite 的 ZIP。' },
        tables: { type: 'array', items: { type: 'string' }, description: '要发布的表名（精确表名），至少一个。' },
        limitRows: { type: 'integer', minimum: 0, description: '每张表最多取多少行；0 或省略表示不限制。' },
        schema: { type: 'object', additionalProperties: true, description: '可选表结构定义；省略时自动分析所选表的子集。' },
        dedupe: { type: 'string', enum: ['exact', 'none'], description: '上传前去重模式：exact 删除完全相同的行（默认）；none 不去重。' },
        mode: { type: 'string', enum: ['single', 'batch'], description: '上传方式：single 单条循环录入（默认）；batch 分批批量导入（默认每批 1000 条）。' },
        concurrency: { type: 'integer', minimum: 1, maximum: 8, description: '单条模式下同时写入的记录数，1-8。' },
        batchSize: { type: 'integer', minimum: 1, maximum: 10000, description: 'batch 模式每次批量导入的记录数，默认 1000。' },
        background: { type: 'boolean', description: '是否把上传阶段作为后台任务运行，默认 true。' },
      },
      required: ['dataFiles', 'tables'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      const workspace = workspaceOf(exec);
      const dataFiles = resolveFileList(args.dataFiles, workspace, 'dataFiles');
      const tables = Array.isArray(args.tables) ? args.tables.map(String) : [];
      const selection = await createSqliteSelection({
        dataFiles,
        tables,
        limitRows: args.limitRows,
        settings,
      });
      const originalBase = path.basename(dataFiles[0], path.extname(dataFiles[0]));
      const selectedDescription = `本知识库从 ${path.basename(dataFiles[0])} 选择了 ${selection.tables.length} 张表：${selection.tables.map((table) => `${table.name}（${table.rows.toLocaleString()} 行）`).join('、')}。`;
      const prepared = await prepareBookPlan({
        ...args,
        dataFiles: selection.dataFiles,
        title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : `${originalBase} · 选择性发布`,
        description: typeof args.description === 'string' && args.description.trim() ? args.description : (args.descriptionFile ? undefined : selectedDescription),
      }, exec);
      const result = await startUploadTask({
        plan: prepared.plan,
        client: prepared.client,
        session: prepared.session,
        background: args.background !== false,
        exec,
        created: true,
      });
      const lines = [
        `选择性发布：选择 ${selection.tables.length} 张表，合计 ${selection.tables.reduce((sum, table) => sum + table.rows, 0).toLocaleString()} 行${selection.limitRows > 0 ? `（每表上限 ${selection.limitRows.toLocaleString()} 行）` : '（未限制行数）'}。`,
        `所选表：${selection.tables.map((table) => `${table.name}（${table.rows.toLocaleString()} 行）`).join('、')}`,
        `本地子集：${selection.dataFiles[0]}`,
        formatUploadStart(prepared.plan, prepared.session, result, true),
      ];
      return lines.join('\n');
    },
  };

  const publishTool = {
    name: 'ditushu_publish',
    description: '一步完成知识库发布：读取数据文件和介绍，自动分析或使用给定 schema，创建知识库，然后上传全部记录。数据包含地理字段时，会自动生成地图并配置分层的 maptalks 样式与缩放可见性。默认在后台任务中上传，创建阶段会返回知识库链接和任务 ID，上传进度与最终成功/失败统计通过 job_output 读取，并写入错误报告；background=false 时会等待全部完成再返回。单条上传优先；mode=batch 可切换批量导入；单条模式支持 concurrency 提高大数据量吞吐。适合用户直接说“把这些数据发布到地图书”时使用。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '知识库标题；省略时从介绍文件首行或数据文件名推导。' },
        summary: { type: 'string', description: '一句话简介，最多 64 个字符；省略时从介绍中提取。' },
        description: { type: 'string', description: '知识库详细介绍，可以是纯文本或 HTML；提供 descriptionFile 时可省略。' },
        descriptionFile: { type: 'string', description: '介绍文件路径（.docx/.txt/.md/.markdown/.html/.htm）。' },
        license: { type: 'string', enum: ['CC0', 'CC BY 4.0', 'CC BY-SA 4.0', 'CC BY-ND 4.0', 'CC BY-NC 4.0', 'CC BY-NC-SA 4.0', 'CC BY-NC-ND 4.0'], description: '共享许可协议；不设置时留空。' },
        tags: { type: 'array', items: { type: 'string' }, description: '知识库标签。' },
        mapTitle: { type: 'string', description: '地图标题；省略时使用知识库标题加“地图”。仅在数据包含地理字段时生效。' },
        dataFiles: { type: 'array', items: { type: 'string' }, description: '数据文件路径，至少一个。支持 Excel、CSV、JSON、GeoJSON、Shapefile、SQLite、Word、地图书编辑器 .ageeye 工程和包含 Shapefile/SQLite 的 ZIP。' },
        schema: {
          type: 'object',
          additionalProperties: true,
          description: '可选表结构定义。通常直接使用 ditushu_inspect 返回的 suggestedSchema；省略时自动分析。',
        },
        dedupe: { type: 'string', enum: ['exact', 'none'], description: '上传前去重模式：exact 删除完全相同的行（默认）；none 不去重。' },
        mode: { type: 'string', enum: ['single', 'batch'], description: '上传方式：single 单条循环录入（默认）；batch 分批批量导入（默认每批 1000 条）。' },
        concurrency: { type: 'integer', minimum: 1, maximum: 8, description: '单条模式下同时写入的记录数，1-8，默认 1。数据量大且服务器允许时可提高；不改变逐条结果和异常处理。' },
        batchSize: { type: 'integer', minimum: 1, maximum: 10000, description: 'batch 模式每次批量导入的记录数，默认 1000。' },
        background: { type: 'boolean', description: '是否把上传阶段作为后台任务运行，默认 true。设为 false 时等待全部完成。' },
      },
      required: ['dataFiles'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      if (!Array.isArray(args.dataFiles)) throw new InputError('dataFiles 必须是文件路径数组。');
      const prepared = await prepareBookPlan(args, exec);
      const result = await startUploadTask({
        plan: prepared.plan,
        client: prepared.client,
        session: prepared.session,
        background: args.background !== false,
        exec,
        created: true,
      });
      return formatUploadStart(prepared.plan, prepared.session, result, true);
    },
  };

  const snapshotTool = {
    name: 'ditushu_snapshot',
    description: '把一个已保存发布计划的待上传数据快照导出到本地目录。快照包含 schema、服务端结构、按服务端计数校正过的计划副本，以及按表拆分、可直接上传的待上传 JSONL 文档和问题行清单。适用于上传中断后的备份、迁移、离线检查，以及单独复现批量导入性能问题。默认会读取当前登录站点的实际表记录数并据此跳过已写入的行；即使没有登录或服务器不可用，也可按本地计划进度离线导出。输出目录必须尚不存在。',
    parameters: {
      type: 'object',
      properties: {
        bookId: { type: 'string', description: '插件创建并保存了发布计划的知识库 ID。' },
        outputDir: { type: 'string', description: '快照目录；必须尚不存在。省略时在插件状态目录的 snapshots/ 下生成带时间戳的目录。' },
        reconcile: { type: 'boolean', description: '默认 true：读取当前登录站点的表记录数，用服务端已存在的记录数推进快照的待上传起点。设为 false 时只按本地计划进度导出。' },
        includeUploaded: { type: 'boolean', description: '默认 false，只导出待上传行；设为 true 时从第 1 行开始导出全部数据。' },
      },
      required: ['bookId'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = ensureArgs(rawArgs);
      if (args.bookId === undefined || args.bookId === null || String(args.bookId).trim() === '') throw new InputError('bookId 不能为空。');
      const bookId = String(args.bookId).trim();
      const plan = await loadPlan(settings, bookId);
      if (!plan) throw new InputError(`没有找到知识库 ${bookId} 的发布计划。只有插件创建并保存了计划的知识库才能生成待上传快照。`);
      const workspace = workspaceOf(exec);
      const outputDir = args.outputDir
        ? resolveUserPath(args.outputDir, workspace)
        : path.join(stateRoot(settings), 'snapshots', `${bookId}-${nowStamp()}`);

      const warnings = [];
      let remoteCounts = null;
      let remoteStatus = 'skipped';
      if (args.reconcile !== false) {
        try {
          const session = await loadSession(ctx);
          if (!session) {
            remoteStatus = 'not-logged-in';
            warnings.push('当前没有登录会话，未读取服务端表记录数；将按本地发布计划进度导出。');
          } else if (normalizeBaseUrl(session.baseUrl) !== normalizeBaseUrl(plan.baseUrl)) {
            remoteStatus = 'site-mismatch';
            warnings.push('当前登录站点与发布计划不一致，未读取服务端表记录数；将按本地发布计划进度导出。');
          } else if (plan.userId !== undefined && Number(plan.userId) !== Number(session.user?.id)) {
            remoteStatus = 'account-mismatch';
            warnings.push('当前登录账号与发布计划不一致，未读取服务端表记录数；将按本地发布计划进度导出。');
          } else {
            const { client } = await clientFromSession(ctx);
            const book = await client.getBook(plan.bookId);
            remoteCounts = {};
            for (const table of book?.structure?.tables || []) {
              remoteCounts[table.id] = Number(table.statistics?.document_count) || 0;
            }
            remoteStatus = 'server';
          }
        } catch (error) {
          remoteStatus = 'failed';
          warnings.push(`读取服务端表记录数失败：${describeError(error)}。将按本地发布计划进度导出。`);
        }
      } else {
        remoteStatus = 'disabled';
        warnings.push('reconcile=false：未读取服务端表记录数，将按本地发布计划进度导出。');
      }

      const result = await writePendingSnapshot({
        plan,
        outputDir,
        includeUploaded: args.includeUploaded === true,
        remoteCounts,
      });
      const manifest = result.manifest;
      const lines = [];
      lines.push('已保存待上传数据快照。');
      lines.push(`知识库：${plan.title}（ID ${plan.bookId}）`);
      lines.push(`目录：${result.outputDir}`);
      lines.push(`服务器核对：${remoteStatus === 'server' ? '已读取服务端表记录数' : '未读取服务端表记录数'}`);
      lines.push(`主表待上传：${manifest.totals.pendingMainRows} 行；字典表待上传：${manifest.totals.pendingDictionaryRows} 行；有效上传文档：${manifest.totals.pendingDocuments} 条。`);
      if (manifest.totals.invalidRows > 0 || manifest.totals.skippedRows > 0 || manifest.totals.warningRows > 0) {
        lines.push(`问题行：失败 ${manifest.totals.invalidRows}，跳过 ${manifest.totals.skippedRows}，数据警告 ${manifest.totals.warningRows}；详情见 pending/*.issues.jsonl。`);
      }
      for (const table of manifest.tables) {
        if (table.pendingRows === 0) continue;
        const serverPart = table.serverCount === null || table.serverCount === undefined ? '' : `，服务端 ${table.serverCount}`;
        lines.push(`- ${table.title}：待上传 ${table.pendingRows} 行（总 ${table.total}，本地进度 ${table.plannedDone}${serverPart}）${table.file ? `，文件 ${table.file}` : ''}`);
      }
      for (const warning of [...warnings, ...(manifest.warnings || [])]) lines.push(`提示：${warning}`);
      lines.push(`清单：${result.manifestPath}`);
      lines.push(`说明：${result.readmePath}`);
      return lines.join('\n');
    },
  };

  ctx.tools.register(loginTool);
  ctx.tools.register(booksTool);
  ctx.tools.register(analyzeTool);
  ctx.tools.register(inspectTool);
  ctx.tools.register(createBookTool);
  ctx.tools.register(uploadTool);
  ctx.tools.register(publishSelectionTool);
  ctx.tools.register(addToBookTool);
  ctx.tools.register(publishMultiTool);
  ctx.tools.register(publishTool);
  ctx.tools.register(snapshotTool);
}
