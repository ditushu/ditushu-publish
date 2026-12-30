import fs from 'node:fs/promises';
import path from 'node:path';
import {
  cleanText,
  geometryFamily,
  hashText,
  isGeometryObject,
  uniqueHeaders,
} from './util.js';
import { InputError } from './errors.js';

const FEATURE_LAYER_TYPES = new Set(['basicMark', 'pointMark', 'lineStringMark', 'polygonMark']);
const GEOMETRY_TYPES = new Set(['Point', 'LineString', 'Polygon', 'MultiPoint', 'MultiLineString', 'MultiPolygon']);
const BASE_TILE_BY_AGEeye = {
  bingVector: 'tiandituTerrain',
  bingTerrainTranslucent: 'tiandituTerrain',
  arcgisGEBCO: 'terrain',
};
const FAMILY_LABEL = { point: '点', linestring: '线', polygon: '面', geojson: '要素' };

function makeDatasetId(file, layerId, family) {
  return `ds_${hashText(`${file}\u0000ageeye\u0000${layerId}\u0000${family}`, 12)}`;
}

function cleanStyle(style) {
  if (!style || typeof style !== 'object') return null;
  return style;
}

function styleSheetsOf(ageeye) {
  const sheets = Array.isArray(ageeye.styleSheets)
    ? ageeye.styleSheets
    : Object.values(ageeye.styleSheets || {});
  const byId = new Map();
  const ordered = [];
  for (const sheet of sheets) {
    if (!sheet || typeof sheet !== 'object' || !sheet.id) continue;
    byId.set(sheet.id, sheet);
    ordered.push(sheet);
  }
  return { byId, ordered };
}

function featureLayersOf(ageeye) {
  if (Array.isArray(ageeye.layers)) {
    const features = ageeye.features && typeof ageeye.features === 'object' ? ageeye.features : {};
    return ageeye.layers
      .filter((layer) => layer && FEATURE_LAYER_TYPES.has(layer.type))
      .map((layer) => ({
        id: layer.id,
        name: cleanText(layer.name) || layer.id,
        kind: layer.type,
        begin: layer.begin,
        nodes: features[layer.id] && typeof features[layer.id] === 'object' ? features[layer.id] : {},
      }));
  }
  if (ageeye.layers && typeof ageeye.layers === 'object' && ageeye.begin !== undefined && !ageeye.features) {
    return [{
      id: 'flat',
      name: cleanText(ageeye.title) || '地图要素',
      kind: 'flat',
      begin: ageeye.begin,
      nodes: ageeye.layers,
    }];
  }
  if (ageeye.features && typeof ageeye.features === 'object') {
    return Object.entries(ageeye.features)
      .filter(([, value]) => value && typeof value === 'object' && value.layers)
      .map(([id, value]) => ({
        id,
        name: cleanText(value.name) || id,
        kind: value.type || 'flat',
        begin: value.begin,
        nodes: value.layers,
      }));
  }
  return [];
}

function geometryOfNode(node) {
  if (!node || !GEOMETRY_TYPES.has(node.type) || node.coord === undefined) return null;
  return { type: node.type, coordinates: node.coord };
}

function collectFeatures(layer) {
  const features = [];
  const seen = new Set();
  const walk = (id, pathNames) => {
    let current = id;
    while (current && !seen.has(current)) {
      seen.add(current);
      const node = layer.nodes[current];
      if (!node) break;
      const geometry = geometryOfNode(node);
      const name = cleanText(node.name);
      if (geometry) features.push({ id: current, node, geometry, path: pathNames });
      if (node.children) {
        walk(node.children, name ? [...pathNames, name] : pathNames);
      }
      current = node.next;
    }
  };
  walk(layer.begin, []);
  return features;
}

function uniqueCategoryValue(value, used) {
  const base = cleanText(value) || '未分类';
  let candidate = base;
  let index = 2;
  while (used.has(candidate)) {
    candidate = `${base}（${index}）`;
    index += 1;
  }
  used.add(candidate);
  return candidate;
}

function categoryForFeature(feature, sheets, inlineCategories) {
  const raw = cleanStyle(feature.node.style);
  if (raw?.href) {
    const sheet = sheets.byId.get(raw.href);
    if (sheet) {
      return {
        key: `sheet:${sheet.id}`,
        styleSheetId: sheet.id,
        title: cleanText(sheet.title) || sheet.id,
        symbol: cleanStyle(sheet.symbol) || {},
        styleType: sheet.type,
        declaration: raw,
        inline: false,
      };
    }
  }
  if (raw && Object.keys(raw).length > 0) {
    const key = `inline:${hashText(JSON.stringify(raw), 16)}`;
    let category = inlineCategories.get(key);
    if (!category) {
      category = {
        key,
        styleSheetId: null,
        title: '',
        symbol: raw,
        styleType: null,
        declaration: raw,
        inline: true,
      };
      inlineCategories.set(key, category);
    }
    return category;
  }
  const sheet = sheets.byId.get('default');
  return {
    key: 'sheet:default',
    styleSheetId: 'default',
    title: cleanText(sheet?.title) || '默认',
    symbol: cleanStyle(sheet?.symbol) || {},
    styleType: sheet?.type,
    declaration: null,
    inline: false,
  };
}

function tableTitleFor(layer, family, categories, collectionTitle) {
  if (layer.kind === 'flat') {
    if (categories.length === 1) return categories[0].title;
    return collectionTitle || layer.name;
  }
  const name = cleanText(layer.name);
  const generic = !name || /标注图层|basicMark|标注/iu.test(name);
  if (generic) {
    if (categories.length === 1) return categories[0].title;
    if (family === 'point') return '地点';
    if (family === 'linestring') return '线路';
    if (family === 'polygon') return '区域';
    return '要素';
  }
  return name;
}

function tableDescriptionFor(collection, layer, family, categories) {
  const names = [...new Set(categories.map((category) => category.title).filter(Boolean))];
  return [
    `${collection.title || ''}的${FAMILY_LABEL[family] || ''}要素`,
    layer.name ? `来自 .ageeye 的「${layer.name}」图层` : '',
    names.length > 0 ? `类别：${names.join('、')}` : '',
  ].filter(Boolean).join('；') + '。';
}

function ageeyeProperties(ageeye) {
  const definitions = Array.isArray(ageeye.layerProperties) ? ageeye.layerProperties : [];
  const byName = new Map();
  for (const definition of definitions) {
    if (!definition || typeof definition !== 'object' || !definition.name) continue;
    byName.set(definition.name, definition);
  }
  return byName;
}

function propertyHeaders(ageeye, features, usedHeaders) {
  const definitions = ageeyeProperties(ageeye);
  const names = [];
  for (const feature of features) {
    const properties = feature.node.properties && typeof feature.node.properties === 'object' ? feature.node.properties : {};
    for (const key of Object.keys(properties)) names.push(key);
  }
  for (const name of definitions.keys()) names.push(name);
  const headers = [];
  for (const name of names) {
    const definition = definitions.get(name);
    let title = cleanText(definition?.title) || cleanText(name) || '属性';
    let candidate = title;
    let index = 2;
    while (usedHeaders.has(candidate)) {
      candidate = `${title}（${index}）`;
      index += 1;
    }
    usedHeaders.add(candidate);
    headers.push({ name, title: candidate });
  }
  return headers;
}

function countDuplicates(rows, geometry) {
  const seen = new Set();
  let duplicates = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const key = JSON.stringify([rows[index], geometry[index] || null]);
    if (seen.has(key)) duplicates += 1;
    else seen.add(key);
  }
  return duplicates;
}

function baseTileOf(ageeye) {
  const base = Array.isArray(ageeye.layers)
    ? ageeye.layers.find((layer) => layer && !FEATURE_LAYER_TYPES.has(layer.type))
    : Array.isArray(ageeye.tileLayer) ? ageeye.tileLayer[0] : null;
  const name = base?.name || '';
  for (const [key, tile] of Object.entries(BASE_TILE_BY_AGEeye)) {
    if (name === key || name.toLowerCase().includes(key.toLowerCase())) return tile;
  }
  return 'tiandituTerrain';
}

function numericCoordinate(value) {
  return Array.isArray(value) && value.length >= 2 && Number.isFinite(Number(value[0])) && Number.isFinite(Number(value[1]))
    ? [Number(value[0]), Number(value[1])]
    : null;
}

function collectionOf(ageeye, file) {
  const center = numericCoordinate(ageeye.center);
  const zoom = Number.isFinite(Number(ageeye.zoom)) ? Number(ageeye.zoom) : null;
  const tags = Array.isArray(ageeye.tags) ? ageeye.tags.map((tag) => cleanText(tag)).filter(Boolean) : [];
  return {
    format: 'ageeye',
    file,
    version: ageeye.version || '',
    uuid: ageeye.uuid || '',
    title: cleanText(ageeye.title) || path.basename(file, path.extname(file)),
    description: typeof ageeye.description === 'string' ? ageeye.description : '',
    tags,
    center,
    zoom,
    baseTile: baseTileOf(ageeye),
    mapTitle: cleanText(ageeye.title) || path.basename(file, path.extname(file)),
  };
}

export async function readAgeeye(file) {
  let ageeye;
  try {
    ageeye = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    throw new InputError(`.ageeye 解析失败：${path.basename(file)}（${error.message}）`);
  }
  if (!ageeye || typeof ageeye !== 'object') {
    throw new InputError(`.ageeye 文件内容不是对象：${path.basename(file)}`);
  }
  const layers = featureLayersOf(ageeye);
  if (layers.length === 0) {
    throw new InputError(`.ageeye 文件中没有找到可导入的要素图层：${path.basename(file)}`);
  }
  const sheets = styleSheetsOf(ageeye);
  const collection = collectionOf(ageeye, file);
  const datasets = [];

  for (const layer of layers) {
    const features = collectFeatures(layer);
    if (features.length === 0) continue;
    const inlineCategories = new Map();
    const categoriesByKey = new Map();
    const rawEntries = [];
    const grouped = new Map();
    const usedCategoryValues = new Set();

    for (const feature of features) {
      const category = categoryForFeature(feature, sheets, inlineCategories);
      if (!categoriesByKey.has(category.key)) categoriesByKey.set(category.key, category);
      const family = geometryFamily(feature.geometry.type);
      rawEntries.push({ feature, categoryKey: category.key, family, group: feature.path.join(' / ') });
    }

    const sheetOrder = new Map(sheets.ordered.map((sheet, index) => [sheet.id, index]));
    for (const category of categoriesByKey.values()) {
      if (category.inline) {
        const families = new Set(rawEntries.filter((entry) => entry.categoryKey === category.key).map((entry) => entry.family));
        if (families.size === 1) {
          const [family] = families;
          category.title = family === 'linestring' ? '其他线型' : family === 'point' ? '其他地点' : family === 'polygon' ? '其他区域' : '其他样式';
        } else {
          category.title = '其他样式';
        }
      } else {
        category.title = category.title || '默认';
      }
      category.order = category.styleSheetId && sheetOrder.has(category.styleSheetId)
        ? sheetOrder.get(category.styleSheetId)
        : Number.MAX_SAFE_INTEGER;
    }
    const orderedCategories = [...categoriesByKey.values()].sort((a, b) => a.order - b.order);
    for (const category of orderedCategories) {
      category.value = uniqueCategoryValue(category.title, usedCategoryValues);
    }

    for (const raw of rawEntries) {
      const family = raw.family;
      const geometryType = ['point', 'linestring', 'polygon'].includes(family) ? family : 'geojson';
      if (!grouped.has(family)) grouped.set(family, []);
      grouped.get(family).push({
        feature: raw.feature,
        categoryKey: raw.categoryKey,
        categoryValue: categoriesByKey.get(raw.categoryKey).value,
        group: raw.group,
        geometryType,
      });
    }

    for (const [family, entries] of grouped) {
      const categories = orderedCategories.filter((category) => entries.some((entry) => entry.categoryKey === category.key));
      const usedHeaders = new Set(['名称', '备注', '类别', '分组']);
      const propertyDefs = propertyHeaders(ageeye, entries.map((entry) => entry.feature), usedHeaders);
      const headers = uniqueHeaders(['名称', '备注', '类别', '分组', ...propertyDefs.map((property) => property.title)]);
      const rows = [];
      const geometry = [];
      const rowNumbers = [];
      for (const entry of entries) {
        const node = entry.feature.node;
        const properties = node.properties && typeof node.properties === 'object' ? node.properties : {};
        const values = [
          cleanText(node.name),
          typeof node.note === 'string' ? cleanText(node.note) : '',
          entry.categoryValue,
          entry.group,
          ...propertyDefs.map((property) => cleanText(properties[property.name] ?? ageeyeProperties(ageeye).get(property.name)?.default)),
        ];
        rows.push(values);
        geometry.push(entry.feature.geometry);
        rowNumbers.push(rows.length);
      }
      const title = tableTitleFor(layer, family, categories, collection.title);
      const dataset = {
        id: makeDatasetId(file, layer.id, family),
        format: 'ageeye',
        title,
        displayTitle: title,
        description: tableDescriptionFor(collection, layer, family, categories),
        source: { file, format: 'ageeye', ageeyeLayer: layer.id, ageeyeGeometry: family },
        headers,
        rows,
        geometry,
        geometryType: family,
        rowNumbers,
        originalRows: rows.length,
        emptyRowsRemoved: 0,
        emptyColumnsRemoved: 0,
        duplicateRows: countDuplicates(rows, geometry),
        dictionaries: false,
        notes: ['来源为地图书编辑器 .ageeye 工程文件，按要素图层和几何类型拆表；类别来自编辑器样式，分组来自图层树。'],
        ageeye: {
          layerId: layer.id,
          layerName: layer.name,
          layerKind: layer.kind,
          geometryFamily: family,
          categoryHeader: '类别',
          groupHeader: '分组',
          titleFieldHeader: '名称',
          categories: categories.map((category) => ({
            key: category.key,
            value: category.value,
            title: category.title,
            styleSheetId: category.styleSheetId,
            styleType: category.styleType,
            symbol: category.symbol,
          })),
        },
        collection,
      };
      datasets.push(dataset);
    }
  }

  if (datasets.length === 0) {
    throw new InputError(`.ageeye 文件中没有找到带坐标的要素：${path.basename(file)}`);
  }
  return datasets;
}
