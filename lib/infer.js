import {
  fieldTypeForGeometryType,
  isGeometryObject,
  LIMITS,
  parseBoolean,
  parseDateOnly,
  parseDateTime,
  parseNumber,
  slugify,
  truncateText,
  uniqueId,
  uniqueTitle,
} from './util.js';

const ANALYSIS_ROWS = 20000;

const ID_HEADER_RE = /(^|[_\s-])(id|uid|uuid|code|no|number|tel|phone|mobile)([_\s-]|$)/i;
const ID_HEADER_CN_RE = /(编号|代码|编码|学号|工号|电话|手机号|邮编|身份证|账号|卡号)/;
const YEAR_HEADER_RE = /(年份|年度|公元|公历|year|年\s*$)/i;
const DATE_HEADER_RE = /(日期|时间|出生|卒年|逝世|date|time|datetime)/i;
const URL_HEADER_RE = /(网址|链接|网站|url|link|website)/i;
const TEXT_HEADER_RE = /(简介|介绍|描述|说明|备注|正文|内容|全文|detail|description|content|note|summary|abstract)/i;

function isBlank(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function unwrapGeometry(value) {
  if (value && typeof value === 'object' && value.type === 'Feature' && value.geometry) return value.geometry;
  return value;
}

function headerIsId(header) {
  return ID_HEADER_RE.test(header) || ID_HEADER_CN_RE.test(header);
}

function looksLikeDateOnly(value) {
  if (value instanceof Date) return !Number.isNaN(value.getTime()) && !hasTimeComponent(value);
  if (typeof value !== 'string') return false;
  return parseDateOnly(value) !== null && !/[T\s]\d{1,2}:\d{2}/.test(value);
}

function looksLikeDateTime(value) {
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (typeof value !== 'string') return false;
  if (parseDateOnly(value) !== null) return false;
  return /[T\s]\d{1,2}:\d{2}/.test(value) && parseDateTime(value) !== null;
}

function isUrlLike(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function numericCompatible(values) {
  if (values.length === 0) return false;
  let numeric = 0;
  for (const value of values) {
    if (typeof value === 'string' && /^0\d+/.test(value.trim())) continue;
    if (parseNumber(value) !== null) numeric += 1;
  }
  return numeric / values.length >= 0.95;
}

function dateCompatible(values) {
  if (values.length === 0) return 0;
  let matched = 0;
  for (const value of values) {
    if (value instanceof Date) matched += 1;
    else if (looksLikeDateOnly(value) || looksLikeDateTime(value)) matched += 1;
  }
  return matched / values.length;
}

function hasTimeComponent(date) {
  return date.getHours() !== 0 || date.getMinutes() !== 0 || date.getSeconds() !== 0;
}

function numericStrings(values) {
  return values.every((value) => {
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value !== 'string') return false;
    const text = value.trim();
    if (!text) return false;
    if (/^0\d+/.test(text)) return false;
    return parseNumber(text) !== null;
  });
}

function valueKey(value) {
  if (value instanceof Date) return `date:${value.getTime()}`;
  if (value && typeof value === 'object') {
    try {
      return `json:${JSON.stringify(value)}`;
    } catch {
      return 'json:[object]';
    }
  }
  return `${typeof value}:${value}`;
}

function displayValue(value, limit = 80) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'object') {
    try {
      return truncateText(JSON.stringify(value), limit);
    } catch {
      return '[对象]';
    }
  }
  return truncateText(String(value).replace(/\s+/g, ' '), limit);
}

export function widgetForType(type) {
  switch (type) {
    case 'text': return 'editor';
    case 'int':
    case 'float':
    case 'year': return 'number';
    case 'date':
    case 'datetime': return 'date';
    case 'boolean': return 'toggle';
    case 'url': return 'input';
    case 'array': return 'tag';
    case 'foreign':
    case 'm2m': return 'select';
    case 'point':
    case 'linestring':
    case 'polygon':
    case 'geojson':
    case 'mark': return 'geometry';
    case 'image':
    case 'video':
    case 'document':
    case 'map':
    case 'file': return 'file';
    case 'color': return 'color';
    default: return 'input';
  }
}

export function titleUsable(type) {
  return ['string', 'int', 'float', 'url', 'color', 'date', 'year'].includes(type);
}

/**
 * Infer one column's Ditushu field type and useful statistics.
 * The inference is deliberately conservative: ambiguous cells stay text.
 */
export function inferColumn(dataset, columnIndex, options = {}) {
  const header = dataset.headers[columnIndex] ?? '';
  const limit = options.analysisRows ?? ANALYSIS_ROWS;
  const values = [];
  const ignored = [];
  const rowCount = dataset.rows.length;
  const sampleCount = Math.min(rowCount, limit);
  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
    const index = rowCount <= sampleCount
      ? sampleIndex
      : Math.min(rowCount - 1, Math.floor(((sampleIndex + 0.5) * rowCount) / sampleCount));
    const value = dataset.rows[index][columnIndex];
    if (isBlank(value)) {
      ignored.push(index);
      continue;
    }
    values.push(value);
  }
  const nonEmpty = values.length;
  const totalRows = sampleCount;
  const distinct = new Set(values.map(valueKey)).size;
  const examples = [];
  for (const value of values) {
    const text = displayValue(value);
    if (!examples.includes(text)) examples.push(text);
    if (examples.length >= 4) break;
  }
  const stringValues = values.filter((value) => typeof value === 'string');
  const lengths = stringValues.map((value) => Array.from(value).length);
  const maxLength = lengths.length > 0 ? Math.max(...lengths) : 0;
  const avgLength = lengths.length > 0 ? lengths.reduce((sum, length) => sum + length, 0) / lengths.length : 0;
  const hasNewlines = stringValues.some((value) => /[\r\n]/.test(value));
  const hasIdHeader = headerIsId(header);
  const hasYearHeader = YEAR_HEADER_RE.test(header);
  const hasDateHeader = DATE_HEADER_RE.test(header);
  const hasUrlHeader = URL_HEADER_RE.test(header);
  const hasTextHeader = TEXT_HEADER_RE.test(header);

  let type = 'string';
  let rawType = 'string';
  let reason = '';
  if (nonEmpty === 0) {
    type = 'string';
    rawType = 'empty';
  } else if (values.every((value) => {
    const geometry = unwrapGeometry(value);
    return isGeometryObject(geometry);
  })) {
    const geometryTypes = new Set(values.map((value) => unwrapGeometry(value).type));
    rawType = 'geometry';
    if (geometryTypes.size === 1) {
      type = fieldTypeForGeometryType([...geometryTypes][0]);
    } else {
      const families = new Set([...geometryTypes].map((geometryType) => fieldTypeForGeometryType(geometryType)));
      type = families.size === 1 ? [...families][0] : 'geojson';
    }
    reason = '全部为非空 GeoJSON 几何对象';
  } else if (values.every((value) => value instanceof Date)) {
    rawType = 'date';
    type = values.some(hasTimeComponent) ? 'datetime' : 'date';
    reason = 'Excel 日期单元格';
  } else if (values.every((value) => typeof value === 'boolean')) {
    rawType = 'boolean';
    type = 'boolean';
    reason = '全部为布尔值';
  } else if (values.every((value) => Array.isArray(value))) {
    rawType = 'array';
    type = 'array';
    reason = '全部为数组';
  } else if (values.every((value) => value !== null && typeof value === 'object' && !Array.isArray(value))) {
    rawType = 'object';
    type = 'string';
    reason = 'JSON 对象按字符串保存';
  } else if (!hasIdHeader && numericCompatible(values)) {
    const numbers = values.map((value) => parseNumber(value)).filter((number) => number !== null);
    const allIntegers = numbers.every((number) => Number.isInteger(number));
    const yearRange = numbers.length > 0 && numbers.every((number) => number >= 1000 && number <= 2200);
    rawType = 'number';
    if (allIntegers) {
      type = hasYearHeader && yearRange ? 'year' : 'int';
      reason = type === 'year' ? '数值列且表头表示年份' : '整数列';
    } else {
      type = 'float';
      reason = '数值列';
    }
    if (type !== 'year' && values.some((value) => typeof value === 'string' && /^0\d+/.test(value.trim()))) {
      type = 'string';
      rawType = 'identifier';
      reason = '存在以 0 开头的编号值，按字符串保存';
    }
  } else if (values.every((value) => typeof value === 'string') && values.every(isUrlLike)) {
    rawType = 'url';
    type = 'url';
    reason = '全部为网址';
  } else if (values.every(isBoolString)) {
    rawType = 'boolean-string';
    type = 'boolean';
    reason = '全部为是/否或 true/false';
  } else if (dateCompatible(values) >= 0.95) {
    const hasTime = values.some((value) => value instanceof Date ? hasTimeComponent(value) : looksLikeDateTime(value));
    type = hasTime ? 'datetime' : 'date';
    rawType = 'date-string';
    reason = hasTime ? '日期时间字符串' : '日期字符串';
  } else if (hasTextHeader && (maxLength > 160 || hasNewlines)) {
    type = 'text';
    rawType = 'text';
    reason = '长文本列';
  } else {
    type = 'string';
    rawType = 'string';
  }

  if (values.length > 0 && ['int', 'float', 'year'].includes(type)) {
    const numericCount = values.filter((value) => parseNumber(value) !== null).length;
    if (numericCount < values.length) {
      reason += `；${values.length - numericCount} 个值不是数字`;
    }
  }

  return {
    columnIndex,
    header,
    type,
    widget: widgetForType(type),
    rawType,
    reason,
    nonEmpty,
    totalRows,
    distinct,
    fillRate: totalRows > 0 ? nonEmpty / totalRows : 0,
    unique: nonEmpty > 0 && distinct === nonEmpty,
    examples,
    maxLength,
    avgLength,
    hasNewlines,
    hasIdHeader,
    hasYearHeader,
    hasDateHeader,
    hasUrlHeader,
    hasTextHeader,
    numericLike: numericStrings(values),
    dateLike: values.length > 0 && values.every(looksLikeDateOnly),
  };
}

function isBoolString(value) {
  if (typeof value !== 'string') return false;
  return parseBoolean(value) !== null;
}

export function analyzeDataset(dataset, options = {}) {
  const columns = dataset.headers.map((_header, index) => inferColumn(dataset, index, options));
  return columns;
}

const FIELD_TITLE_MAP = new Map([
  ['NAME_CH', '简体名'],
  ['NAME_FT', '繁体名'],
  ['NAME_PY', '拼音'],
  ['PRES_LOC', '今址'],
  ['TYPE_CH', '要素类型'],
  ['TYPE_PY', '要素类型（拼音）'],
  ['LEV1_CH', '一级政区'],
  ['LEV1_PY', '一级政区（拼音）'],
  ['LEV2_CH', '二级政区'],
  ['LEV2_PY', '二级政区（拼音）'],
  ['CNTY_CH', '所属县'],
  ['CNTY_PY', '所属县（拼音）'],
  ['LEN1_CH', '所属省'],
  ['DYN_CH', '朝代'],
  ['DYN_PY', '朝代（拼音）'],
  ['LEV_RANK', '排序'],
  ['BEG_YR', '开始年'],
  ['END_YR', '结束年'],
  ['BEG_RULE', '开始规则'],
  ['END_RULE', '结束规则'],
  ['GEO_SRC', '地理信息来源'],
  ['COMPILER', '编纂'],
  ['GEOCOMP', '地理编撰'],
  ['CHECKER', '校勘'],
  ['ENT_DATE', '录入日期'],
  ['AREA', '面积'],
  ['SYS_ID', '系统 ID'],
  ['LKS_ID', '湖泊 ID'],
  ['GEO_ID', '地理 ID'],
  ['NOTE_ID', '注释 ID'],
  ['OBJ_TYPE', '对象类型'],
  ['LOC_ID', '位置 ID'],
  ['X_COORD', 'X 坐标'],
  ['Y_COORD', 'Y 坐标'],
  ['MIDPOINT_X', '中点 X'],
  ['MIDPOINT_Y', '中点 Y'],
  ['FNODE_', '起点节点'],
  ['TNODE_', '终点节点'],
  ['LENGTH', '长度'],
  ['CODED_RIVE', '河道编码'],
  ['CODED_RI_1', '河道编码 2'],
  ['KEY_ID', '键 ID'],
  ['KEY_ID_1', '键 ID 2'],
  ['SYSTEM_ID', '系统 ID'],
  ['RIVERS_ID', '河流 ID'],
  ['MOUTH', '河口'],
  ['ORDER_', '等级'],
  // CBDB main table
  ['C_PERSONID', '人物 ID'],
  ['C_NAME', '姓名（拼音）'],
  ['C_NAME_CHN', '姓名（中文）'],
  ['C_INDEX_YEAR', '指数年'],
  ['C_INDEX_YEAR_TYPE_CODE', '指数年推算方法代码'],
  ['C_INDEX_YEAR_SOURCE_ID', '指数年来源文献 ID'],
  ['C_FEMALE', '是否女性'],
  ['C_INDEX_ADDR_ID', '指数地址 ID'],
  ['C_INDEX_ADDR_TYPE_CODE', '指数地址类型代码'],
  ['C_ETHNICITY_CODE', '族属代码'],
  ['C_HOUSEHOLD_STATUS_CODE', '户籍状态代码'],
  ['C_TRIBE', '部族'],
  ['C_BIRTHYEAR', '出生年'],
  ['C_BY_NH_CODE', '出生年号代码'],
  ['C_BY_NH_YEAR', '出生年号年份'],
  ['C_BY_RANGE', '出生年份范围'],
  ['C_DEATHYEAR', '死亡年'],
  ['C_DY_NH_CODE', '死亡年号代码'],
  ['C_DY_NH_YEAR', '死亡年号年份'],
  ['C_DY_RANGE', '死亡年份范围'],
  ['C_DEATH_AGE', '死亡年龄'],
  ['C_DEATH_AGE_RANGE', '死亡年龄范围'],
  ['C_FL_EARLIEST_YEAR', '最早活动年'],
  ['C_FL_EY_NH_CODE', '最早活动年号代码'],
  ['C_FL_EY_NH_YEAR', '最早活动年号年份'],
  ['C_FL_EY_NOTES', '最早活动年备注'],
  ['C_FL_LATEST_YEAR', '最晚活动年'],
  ['C_FL_LY_NH_CODE', '最晚活动年号代码'],
  ['C_FL_LY_NH_YEAR', '最晚活动年号年份'],
  ['C_FL_LY_NOTES', '最晚活动年备注'],
  ['C_SURNAME', '姓（拼音）'],
  ['C_SURNAME_CHN', '姓（中文）'],
  ['C_MINGZI', '名（拼音）'],
  ['C_MINGZI_CHN', '名（中文）'],
  ['C_DY', '朝代代码'],
  ['C_CHORONYM_CODE', '郡望代码'],
  ['C_NOTES', '备注'],
  ['C_BY_INTERCALARY', '出生年是否闰月'],
  ['C_DY_INTERCALARY', '死亡年是否闰月'],
  ['C_BY_MONTH', '出生月'],
  ['C_DY_MONTH', '死亡月'],
  ['C_BY_DAY', '出生日'],
  ['C_DY_DAY', '死亡日'],
  ['C_BY_DAY_GZ', '出生日干支代码'],
  ['C_DY_DAY_GZ', '死亡日干支代码'],
  ['C_SURNAME_PROPER', '姓（规范）'],
  ['C_MINGZI_PROPER', '名（规范）'],
  ['C_NAME_PROPER', '姓名（规范）'],
  ['C_SURNAME_RM', '姓（罗马拼音）'],
  ['C_MINGZI_RM', '名（罗马拼音）'],
  ['C_NAME_RM', '姓名（罗马拼音）'],
  ['C_CREATED_BY', '创建者'],
  ['C_MODIFIED_BY', '修改者'],
  ['C_CREATED_DATE', '创建日期'],
  ['C_MODIFIED_DATE', '修改日期'],
  // CBDB related tables and common columns
  ['C_ALT_NAME', '别名（拼音）'],
  ['C_ALT_NAME_CHN', '别名（中文）'],
  ['C_ALT_NAME_TYPE_CODE', '别名类型代码'],
  ['C_SEQUENCE', '顺序'],
  ['C_SOURCE', '来源文献 ID'],
  ['C_PAGES', '页码'],
  ['C_STATUS_CODE', '身份代码'],
  ['C_FIRSTYEAR', '起始年'],
  ['C_FY_NH_CODE', '起始年号代码'],
  ['C_FY_NH_YEAR', '起始年号年份'],
  ['C_FY_RANGE', '起始年份范围'],
  ['C_LASTYEAR', '结束年'],
  ['C_LY_NH_CODE', '结束年号代码'],
  ['C_LY_NH_YEAR', '结束年号年份'],
  ['C_LY_RANGE', '结束年份范围'],
  ['C_SUPPLEMENT', '补充说明'],
  ['C_ENTRY_CODE', '入仕方式代码'],
  ['C_EXAM_RANK', '考试名次'],
  ['C_KIN_CODE', '亲属关系代码'],
  ['C_KIN_ID', '亲属人物 ID'],
  ['C_ASSOC_CODE', '社会关系代码'],
  ['C_ASSOC_ID', '社会关系人物 ID'],
  ['C_YEAR', '年份'],
  ['C_AGE', '年龄'],
  ['C_ENTRY_NH_ID', '入仕年号 ID'],
  ['C_ENTRY_NH_YEAR', '入仕年号年份'],
  ['C_ENTRY_DY', '入仕朝代代码'],
  ['C_ENTRY_RANGE', '入仕年份范围'],
  ['C_INST_CODE', '机构代码'],
  ['C_INST_NAME_CODE', '机构名称代码'],
  ['C_EXAM_FIELD', '考试科目'],
  ['C_ENTRY_ADDR_ID', '入仕地点 ID'],
  ['C_PARENTAL_STATUS_CODE', '父母存殁情况代码'],
  ['C_ATTEMPT_COUNT', '考试次数'],
  ['C_POSTING_NOTES', '任职备注'],
  ['C_BI_ROLE_CODE', '机构角色代码'],
  ['C_BI_BEGIN_YEAR', '任职起始年'],
  ['C_BI_BY_NH_CODE', '任职起始年号代码'],
  ['C_BI_BY_NH_YEAR', '任职起始年号年份'],
  ['C_BI_BY_RANGE', '任职起始年份范围'],
  ['C_BI_END_YEAR', '任职结束年'],
  ['C_BI_EY_NH_CODE', '任职结束年号代码'],
  ['C_BI_EY_NH_YEAR', '任职结束年号年份'],
  ['C_BI_EY_RANGE', '任职结束年份范围'],
  ['C_MERGED_FROM_PERSONID', '被合并人物 ID'],
  ['C_ADDR_ID', '地址 ID'],
  ['C_ADDR_NAME_CHN', '地址名称（中文）'],
  ['C_OFFICE_ID', '官职 ID'],
  ['C_TEXTID', '文献 ID'],
  ['C_ASSOC_DF', '社会关系'],
  ['NAME', '名称'],
  ['GB', '行政区划代码'],
]);

const FIELD_HINT_MAP = new Map([
  ['C_PERSONID', 'CBDB 人物唯一编号，用于关联各人物资料表。'],
  ['C_NAME', '人物姓名的罗马拼音。'],
  ['C_NAME_CHN', '人物姓名的中文写法。'],
  ['C_INDEX_YEAR', 'CBDB 用于检索和排序的指数年。'],
  ['C_BY_NH_YEAR', '出生年号对应的年份。'],
  ['C_DY_NH_YEAR', '死亡年号对应的年份。'],
  ['C_SOURCE', '来源文献的编号，对应文献代码表。'],
  ['C_PAGES', '来源文献中的页码或条目位置。'],
  ['C_NOTES', '该条记录的补充说明或编者备注。'],
  ['C_CREATED_BY', '该条记录的创建者。'],
  ['C_MODIFIED_BY', '该条记录的最后修改者。'],
  ['C_CREATED_DATE', '该条记录的创建日期。'],
  ['C_MODIFIED_DATE', '该条记录的最后修改日期。'],
  ['C_FEMALE', '表示人物是否为女性。'],
  ['C_ETHNICITY_CODE', '人物所属族群或部族的代码。'],
  ['C_DY', '人物所属朝代的代码。'],
  ['C_CHORONYM_CODE', '人物郡望的代码。'],
  ['NAME', '行政区划或要素的名称。'],
  ['GB', '行政区划代码。'],
]);

const TABLE_TITLE_MAP = new Map([
  ['BIOG_MAIN', '人物主档'],
  ['ALTNAME_DATA', '人物别名'],
  ['STATUS_DATA', '身份与社会地位'],
  ['ENTRY_DATA', '入仕与科举'],
  ['BIOG_INST_DATA', '人物机构经历'],
  ['MERGED_PERSON_DATA', '合并人物记录'],
  ['ADDR_CODES', '地点与行政区划代码'],
  ['OFFICE_CODES', '职官代码'],
  ['TEXT_CODES', '文献代码'],
  ['KINSHIP_CODES', '亲属关系代码'],
  ['ASSOC_CODES', '社会关系代码'],
  ['ENTRY_CODES', '入仕方式代码'],
  ['STATUS_CODES', '身份代码'],
  ['SOCIAL_INSTITUTION_CODES', '社会机构代码'],
  ['DYNASTIES', '朝代代码'],
  ['NIAN_HAO', '年号代码'],
  ['INDEXYEAR_TYPE_CODES', '指数年类型代码'],
  ['YEAR_RANGE_CODES', '年份范围代码'],
  ['ETHNICITY_TRIBE_CODES', '族群与部族代码'],
  ['CHORONYM_CODES', '郡望代码'],
  ['HOUSEHOLD_STATUS_CODES', '户籍状态代码'],
  ['ALTNAME_CODES', '别名类型代码'],
  ['BIOG_ADDR_CODES', '地址类型代码'],
  ['BIOG_INST_CODES', '人物机构角色代码'],
  ['TEXT_BIBLCAT_CODES', '文献分类代码'],
  ['TEXT_TYPE', '文献类型'],
  ['TEXT_ROLE_CODES', '文献角色'],
  ['中国_省', '中国省级行政区'],
  ['中国_省 (3)', '中国省级行政区'],
  ['中国_市', '中国市级行政区'],
  ['中国_市 (3)', '中国市级行政区'],
  ['中国省级行政区', '中国省级行政区'],
  ['中国市级行政区', '中国市级行政区'],
  ['中国省级行政区标注', '中国省级行政区标注'],
  ['中国市级行政区标注', '中国市级行政区标注'],
  ['中国县级行政区', '中国县级行政区'],
  ['中国县级行政区标注', '中国县级行政区标注'],
  ['省级境界线', '省级境界线'],
  ['市级境界线', '市级境界线'],
  ['县级境界线', '县级境界线'],
  ['境界线', '省级境界线'],
]);

const TABLE_DESCRIPTION_MAP = new Map([
  ['BIOG_MAIN', 'CBDB 人物主档，记录人物编号、姓名、生卒年、籍贯、朝代、郡望等基本信息。'],
  ['ALTNAME_DATA', '人物的别名、字号、别号等名称记录。'],
  ['STATUS_DATA', '人物在不同时期的社会身份、地位及相应年代。'],
  ['ENTRY_DATA', '人物入仕、科举及入仕年龄、科目、地点等记录。'],
  ['BIOG_INST_DATA', '人物在社会机构中的任职、角色和起止年代。'],
  ['MERGED_PERSON_DATA', '人物记录之间的合并关系。'],
  ['ADDR_CODES', 'CBDB 使用的地点与历史行政区划代码。'],
  ['OFFICE_CODES', 'CBDB 使用的官职名称代码。'],
  ['TEXT_CODES', 'CBDB 使用的文献与出处代码。'],
  ['KINSHIP_CODES', 'CBDB 使用的亲属关系类型代码。'],
  ['ASSOC_CODES', 'CBDB 使用的社会关系类型代码。'],
  ['ENTRY_CODES', 'CBDB 使用的入仕方式代码。'],
  ['STATUS_CODES', 'CBDB 使用的社会身份代码。'],
  ['SOCIAL_INSTITUTION_CODES', 'CBDB 使用的社会机构代码。'],
  ['DYNASTIES', 'CBDB 使用的朝代代码。'],
  ['NIAN_HAO', 'CBDB 使用的年号代码。'],
  ['中国_省', '天地图下载的中国省级行政区划面数据，并包含省级境界线。'],
  ['中国_省 (3)', '天地图下载的中国省级行政区划面数据，并包含省级境界线。'],
  ['中国_市', '天地图下载的中国市级行政区划面数据，包含地级市、自治州、地区和盟。'],
  ['中国_市 (3)', '天地图下载的中国市级行政区划面数据，包含地级市、自治州、地区和盟。'],
  ['中国省级行政区', '天地图下载的中国省级行政区划面数据。'],
  ['中国市级行政区', '天地图下载的中国市级行政区划面数据，包含地级市、自治州、地区和盟。'],
  ['中国省级行政区标注', '省级行政区面要素的代表点，用于显示省名标注。'],
  ['中国市级行政区标注', '市级行政区面要素的代表点，用于显示市名标注。'],
  ['中国县级行政区', '天地图下载的中国县级行政区划面数据，包含县、市辖区、县级市和旗。'],
  ['中国县级行政区标注', '县级行政区面要素的代表点，用于显示县名标注。'],
  ['省级境界线', '天地图省级行政区划的境界线。'],
  ['市级境界线', '天地图市级行政区划的境界线。'],
  ['县级境界线', '天地图县级行政区划的境界线。'],
  ['境界线', '省级行政区划的境界线。'],
]);

export function fieldTitleFor(header) {
  return FIELD_TITLE_MAP.get(String(header).toUpperCase()) ?? header;
}

export function fieldHintFor(header) {
  return FIELD_HINT_MAP.get(String(header).toUpperCase()) || `来源列：${header}`;
}

export function tableTitleFor(name) {
  const value = String(name ?? '').trim();
  return TABLE_TITLE_MAP.get(value) || TABLE_TITLE_MAP.get(value.toUpperCase()) || value;
}

export function tableDescriptionFor(name) {
  const value = String(name ?? '').trim();
  return TABLE_DESCRIPTION_MAP.get(value) || TABLE_DESCRIPTION_MAP.get(value.toUpperCase()) || `由数据源「${value}」自动生成。`;
}

export function chooseTitleColumn(columns) {
  let best = null;
  let bestScore = -Infinity;
  for (const column of columns) {
    if (!titleUsable(column.type)) continue;
    const header = column.header.toLowerCase();
    let score = 0;
    if (/^(title|name|名称|姓名|标题|题名|人名|地名|机构名)$/i.test(column.header)) score += 80;
    if (/(名称|姓名|标题|题名|name|title)/i.test(column.header)) score += 35;
    if (column.type === 'string') score += 10;
    if (column.fillRate >= 0.7) score += 12;
    if (column.nonEmpty >= 2 && column.distinct / Math.max(1, column.nonEmpty) >= 0.4) score += 12;
    if (column.distinct <= 1) score -= 10;
    if (/(^|[_\s])(ch|chn|cn|zh)$/i.test(header) || /(中文|简体)/.test(header)) score += 14;
    if (/(^|[_\s])(ft|fan_ti)$/i.test(header) || /(繁体|繁體)/.test(header)) score += 5;
    if (/(^|[_\s])(py|pinyin)$/i.test(header) || /(拼音|pinyin)/.test(header)) score -= 18;
    if (column.header.startsWith('_')) score -= 15;
    if (header === 'id' || column.hasIdHeader) score -= 25;
    if (score > bestScore) {
      best = column;
      bestScore = score;
    }
  }
  return best;
}

function categoricalCandidates(columns, titleColumn, options = {}) {
  if (options.dictionaries === false) return [];
  const candidates = columns.filter((column) => {
    if (column === titleColumn) return false;
    if (column.type !== 'string') return false;
    if (column.hasIdHeader) return false;
    if (/^(url|网址|链接|网址|link|website)$/i.test(column.header)) return false;
    if (/(备注|说明|描述|简介|内容|摘要|note|description|content|summary|abstract)/i.test(column.header)) return false;
    if (column.nonEmpty < 2) return false;
    if (column.distinct < 2 || column.distinct > 100) return false;
    if (column.nonEmpty >= 20 && column.distinct / column.nonEmpty > 0.5) return false;
    if (column.avgLength > 40 || column.maxLength > 120) return false;
    return true;
  });
  return candidates.sort((a, b) => a.distinct - b.distinct || a.columnIndex - b.columnIndex).slice(0, 10);
}

function chooseTextColumn(columns) {
  const candidates = columns.filter((column) => column.type === 'text');
  if (candidates.length === 0) return null;
  return candidates.sort((a, b) => b.maxLength - a.maxLength)[0] ?? null;
}

function dictionaryTableFor(header, usedTableIds, allocateTitle, tableTitle = header, description = '') {
  const id = uniqueId(slugify(header, { maxLength: LIMITS.tableId, prefix: 'dict' }), usedTableIds, LIMITS.tableId, 'dict');
  return {
    id,
    title: allocateTitle(tableTitle),
    description: description || `「${tableTitle}」字段的取值字典。`,
    dictionary: true,
    titleField: 'title',
    fields: [{
      id: 'title',
      title: '名称',
      hint: '该字段的一个去重取值。',
      type: 'string',
      widget: 'input',
      required: true,
      unique: true,
    }],
  };
}

/**
 * Produce a complete default schema from one or more datasets. Low-cardinality
 * string columns become shared dictionary tables; everything else stays local.
 */
export function suggestSchema(datasets, options = {}) {
  const usedTableIds = new Set();
  const usedTableTitles = new Set();
  const dictionaryByHeader = new Map();
  const notes = [];
  const tables = [];

  const allocateTableTitle = (title) => {
    const base = String(title || '数据表').replace(/\s+/g, ' ').trim() || '数据表';
    let candidate = base;
    let n = 2;
    while (usedTableTitles.has(candidate)) {
      candidate = `${base} (${n})`;
      n += 1;
    }
    usedTableTitles.add(candidate);
    return candidate;
  };

  for (const dataset of datasets) {
    const datasetOptions = dataset.dictionaries === false ? { ...options, dictionaries: false } : options;
    const columns = analyzeDataset(dataset, datasetOptions);
    const titleColumn = chooseTitleColumn(columns);
    const titleColumnIndex = titleColumn?.columnIndex;
    const textColumn = chooseTextColumn(columns);
    const categoricals = categoricalCandidates(columns, titleColumn, datasetOptions);
    const categoricalSet = new Set(categoricals.map((column) => column.columnIndex));
    const textIndex = textColumn?.columnIndex;
    const fields = [];
    const usedFieldIds = new Set();
    const usedFieldTitles = new Set();
    const usedColumnIndexes = new Set();

    const rawTableTitle = dataset.displayTitle || dataset.title || '数据表';
    const tableTitle = allocateTableTitle(tableTitleFor(rawTableTitle));
    const tableDescription = dataset.description || tableDescriptionFor(rawTableTitle);
    const tableId = uniqueId(slugify(dataset.title || tableTitle, { maxLength: LIMITS.tableId, prefix: 'table' }), usedTableIds, LIMITS.tableId, 'table');

    const addField = (field, columnIndex = null) => {
      fields.push(field);
      if (columnIndex !== null) usedColumnIndexes.add(columnIndex);
    };

    if (titleColumn) {
      const header = titleColumn.header;
      addField({
        id: 'title',
        title: uniqueTitle(fieldTitleFor(header), usedFieldTitles, LIMITS.fieldTitle),
        hint: fieldHintFor(header),
        type: titleColumn.type,
        widget: widgetForType(titleColumn.type),
        sourceColumn: header,
      }, titleColumnIndex);
    } else {
      addField({
        id: 'title',
        title: uniqueTitle('标题', usedFieldTitles, LIMITS.fieldTitle),
        hint: '由行号自动生成的标题。',
        type: 'string',
        widget: 'input',
        generated: 'rowNumber',
      });
      notes.push(`${tableTitle}：没有可作标题的字段，已添加由行号生成的标题。`);
    }
    usedFieldIds.add('title');

    if (dataset.geometry) {
      const geometryId = usedFieldIds.has('geometry') ? uniqueId('geometry', usedFieldIds, LIMITS.fieldId, 'geometry') : 'geometry';
      if (!usedFieldIds.has(geometryId)) usedFieldIds.add(geometryId);
      addField({
        id: geometryId,
        title: uniqueTitle('位置', usedFieldTitles, LIMITS.fieldTitle),
        hint: '要素的几何位置，用于地图显示。',
        type: dataset.geometryType || 'geojson',
        widget: 'geometry',
      });
    }

    for (const column of columns) {
      if (column.columnIndex === titleColumnIndex) continue;
      if (column.type === 'text' && column.columnIndex === textIndex) {
        let fieldId = 'description';
        if (usedFieldIds.has(fieldId)) fieldId = uniqueId('description', usedFieldIds, LIMITS.fieldId, 'description');
        else usedFieldIds.add(fieldId);
        addField({
          id: fieldId,
          title: uniqueTitle(fieldTitleFor(column.header), usedFieldTitles, LIMITS.fieldTitle),
          hint: fieldHintFor(column.header),
          type: 'text',
          widget: 'editor',
          sourceColumn: column.header,
        }, column.columnIndex);
        continue;
      }
      if (categoricalSet.has(column.columnIndex)) {
        let dictionary = dictionaryByHeader.get(column.header);
        if (!dictionary) {
          dictionary = dictionaryTableFor(column.header, usedTableIds, allocateTableTitle, fieldTitleFor(column.header), fieldHintFor(column.header));
          dictionaryByHeader.set(column.header, dictionary);
          tables.push(dictionary);
        }
        const baseId = slugify(column.header, { maxLength: LIMITS.fieldId, prefix: 'field' });
        let fieldId = baseId === 'description' ? 'description_dict' : baseId;
        fieldId = usedFieldIds.has(fieldId) ? uniqueId(fieldId, usedFieldIds, LIMITS.fieldId, 'field') : fieldId;
        if (!usedFieldIds.has(fieldId)) usedFieldIds.add(fieldId);
        addField({
          id: fieldId,
          title: uniqueTitle(fieldTitleFor(column.header), usedFieldTitles, LIMITS.fieldTitle),
          hint: fieldHintFor(column.header),
          type: 'foreign',
          widget: 'select',
          table: dictionary.id,
          sourceColumn: column.header,
        }, column.columnIndex);
        notes.push(`${tableTitle}：将「${column.header}」拆为关联字典表「${dictionary.title}」。`);
        continue;
      }
      let type = column.type === 'text' ? 'string' : column.type;
      let baseId = slugify(column.header, { maxLength: LIMITS.fieldId, prefix: 'field' });
      if (baseId === 'description' && type !== 'text') baseId = 'description_text';
      let fieldId = baseId;
      if (usedFieldIds.has(fieldId)) fieldId = uniqueId(fieldId, usedFieldIds, LIMITS.fieldId, 'field');
      if (!usedFieldIds.has(fieldId)) usedFieldIds.add(fieldId);
      if (fieldId === 'description' && type !== 'text') {
        fieldId = uniqueId('description_text', usedFieldIds, LIMITS.fieldId, 'field');
      }
      addField({
        id: fieldId,
        title: uniqueTitle(fieldTitleFor(column.header), usedFieldTitles, LIMITS.fieldTitle),
        hint: fieldHintFor(column.header),
        type,
        widget: widgetForType(type),
        sourceColumn: column.header,
      }, column.columnIndex);
    }

    const table = {
      id: tableId,
      title: tableTitle,
      description: tableDescription,
      sourceId: dataset.id,
      titleField: 'title',
      fields,
    };
    // Reorder title, geometry, then the remaining fields, preserving the
    // source order within each group.
    const titleField = fields.find((field) => field.id === table.titleField);
    const geometryField = fields.find((field) => ['point', 'linestring', 'polygon', 'geojson', 'mark'].includes(field.type) && !field.sourceColumn);
    const rest = fields.filter((field) => field !== titleField && field !== geometryField);
    table.fields = [titleField, geometryField, ...rest].filter(Boolean);
    tables.push(table);
  }

  return {
    tables: [...tables.filter((table) => !table.dictionary), ...tables.filter((table) => table.dictionary)],
    notes,
  };
}

/**
 * The finalizer may auto-add dictionary tables for custom schemas. Keep this
 * helper public so both inferred and user-provided schemas share one rule.
 */
export function makeDictionaryTable(id, title) {
  return {
    id,
    title: title || id,
    description: `「${title || id}」字段的取值字典。`,
    dictionary: true,
    titleField: 'title',
    fields: [{
      id: 'title',
      title: '名称',
      hint: '该字段的一个去重取值。',
      type: 'string',
      widget: 'input',
      required: true,
      unique: true,
    }],
  };
}

