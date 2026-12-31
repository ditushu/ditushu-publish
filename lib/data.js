import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import XLSX from 'xlsx';
import mammoth from 'mammoth';
import iconv from 'iconv-lite';
import * as shapefile from 'shapefile';
import { unzipSync } from 'fflate';
import polylabel from 'polylabel';
import proj4 from 'proj4';
import initSqlJs from 'sql.js';
import {
  cleanText,
  geometryFamily,
  hashText,
  isGeometryObject,
  normalizeHeader,
  uniqueHeaders,
} from './util.js';
import { InputError } from './errors.js';
import { readAgeeye } from './ageeye.js';

const require = createRequire(import.meta.url);
const SQL_WASM = require.resolve('sql.js/dist/sql-wasm.wasm');

const SUPPORTED_DATA_EXTENSIONS = new Set([
  '.xlsx', '.xls', '.csv', '.json', '.geojson', '.shp', '.zip', '.db', '.sqlite', '.sqlite3', '.docx', '.ageeye',
]);
const DESCRIPTION_EXTENSIONS = new Set(['.docx', '.txt', '.md', '.markdown', '.html', '.htm']);
const SHAPEFILE_ARCHIVE_EXTENSIONS = new Set(['.shp', '.dbf', '.prj', '.cpg']);
const MAX_ZIP_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 1024 * 1024 * 1024;

function extension(file) {
  return path.extname(file).toLowerCase();
}

function isBlankCell(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function nonEmptyCells(row) {
  return row.filter((cell) => !isBlankCell(cell));
}

function rowIsEmpty(row) {
  return nonEmptyCells(row).length === 0;
}

function rowNumberFor(index) {
  return index + 1;
}

function cleanRow(row) {
  return row.map((cell) => cleanText(cell));
}

function normalizeCell(value) {
  if (value instanceof Date) return value;
  if (typeof value === 'string') return cleanText(value);
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

function makeDatasetId(source, subkey) {
  return `ds_${hashText(`${source.file}\u0000${source.format}\u0000${subkey}`, 12)}`;
}

function makeSource(file, format, extra = {}) {
  return { file, format, ...extra };
}

function datasetTitle(file, suffix) {
  const stem = path.basename(file, path.extname(file));
  return suffix ? `${stem} · ${suffix}` : stem;
}

/**
 * Pick the most plausible header row. Humanistic spreadsheets often have a
 * merged title row above the actual column names, so the first row cannot be
 * assumed to be the header.
 */
export function detectHeaderRow(rows) {
  const sample = rows.slice(0, 30);
  let maxColumns = 0;
  for (const row of sample) maxColumns = Math.max(maxColumns, nonEmptyCells(row).length);
  if (maxColumns === 0) return -1;

  for (let index = 0; index < Math.min(sample.length, 20); index += 1) {
    const row = sample[index];
    const populated = nonEmptyCells(row);
    if (populated.length < 2) continue;
    if (!populated.every((cell) => typeof cell === 'string')) continue;
    const normalized = populated.map(normalizeHeader);
    if (new Set(normalized).size !== normalized.length) continue;
    if (populated.length < Math.max(2, Math.ceil(maxColumns * 0.4))) continue;
    const nextIndex = rows.findIndex((candidate, candidateIndex) => candidateIndex > index && !rowIsEmpty(candidate));
    if (nextIndex === -1) continue;
    if (nonEmptyCells(rows[nextIndex]).length < Math.min(2, populated.length)) continue;
    return index;
  }

  for (let index = 0; index < sample.length; index += 1) {
    if (nonEmptyCells(sample[index]).length >= 1) return index;
  }
  return -1;
}

/**
 * Convert raw row arrays into a cleaned dataset with stable source row numbers.
 */
export function parseTabularRows(rawRows, options = {}) {
  const rows = rawRows.map((row) => (Array.isArray(row) ? row : [row]));
  const headerIndex = options.headerIndex !== undefined && options.headerIndex !== null
    ? options.headerIndex
    : detectHeaderRow(rows);
  if (headerIndex < 0) {
    return {
      headers: [],
      rows: [],
      rowNumbers: [],
      headerRow: null,
      originalRows: 0,
      emptyRowsRemoved: 0,
      emptyColumnsRemoved: 0,
      duplicateRows: 0,
    };
  }

  const headerRow = rows[headerIndex] ?? [];
  const dataRows = rows.slice(headerIndex + 1).map((row, index) => ({
    values: row,
    rowNumber: options.rowNumberFor ? options.rowNumberFor(headerIndex + 1 + index) : headerIndex + 2 + index,
  })).filter((entry) => !rowIsEmpty(entry.values));

  let columnCount = Math.max(headerRow.length, ...dataRows.map((entry) => entry.values.length), 0);
  while (columnCount > 0) {
    const header = columnCount - 1 < headerRow.length ? headerRow[columnCount - 1] : null;
    const hasData = dataRows.some((entry) => !isBlankCell(entry.values[columnCount - 1]));
    if (!isBlankCell(header) || hasData) break;
    columnCount -= 1;
  }
  if (columnCount === 0) {
    return {
      headers: [],
      rows: [],
      rowNumbers: [],
      headerRow: headerIndex + 1,
      originalRows: dataRows.length,
      emptyRowsRemoved: rows.length - headerIndex - 1 - dataRows.length,
      emptyColumnsRemoved: 0,
      duplicateRows: 0,
    };
  }

  const rawHeaders = Array.from({ length: columnCount }, (_unused, column) => headerRow[column]);
  const generatedHeaders = rawHeaders.map((value, column) => {
    const normalized = normalizeHeader(value);
    if (normalized) return normalized;
    const used = dataRows.some((entry) => !isBlankCell(entry.values[column]));
    return used ? `未命名列 ${column + 1}` : '';
  });
  const headersBeforeEmptyRemoval = uniqueHeaders(generatedHeaders);

  const keep = [];
  for (let column = 0; column < columnCount; column += 1) {
    const hasHeader = !isBlankCell(rawHeaders[column]);
    const hasData = dataRows.some((entry) => !isBlankCell(entry.values[column]));
    if (hasHeader || hasData) keep.push(column);
  }

  const headers = uniqueHeaders(keep.map((column) => generatedHeaders[column]));
  const rowsClean = [];
  const rowNumbers = [];
  for (const entry of dataRows) {
    const values = keep.map((column) => normalizeCell(entry.values[column]));
    if (values.every((value) => value === null)) continue;
    rowsClean.push(values);
    rowNumbers.push(entry.rowNumber);
  }

  const duplicates = countDuplicateRows(rowsClean);
  return {
    headers,
    rows: rowsClean,
    rowNumbers,
    headerRow: headerIndex + 1,
    originalRows: dataRows.length,
    emptyRowsRemoved: rows.length - headerIndex - 1 - dataRows.length,
    emptyColumnsRemoved: Math.max(0, headersBeforeEmptyRemoval.length - headers.length),
    duplicateRows: duplicates,
  };
}

function canonicalValue(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return `date:${value.getTime()}`;
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === 'object') {
    try {
      return `json:${JSON.stringify(value)}`;
    } catch {
      return 'json:[unserializable]';
    }
  }
  return value;
}

export function countDuplicateRows(rows, geometry = null) {
  const seen = new Set();
  let duplicates = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const key = JSON.stringify([
      rows[index].map(canonicalValue),
      geometry ? canonicalValue(geometry[index] ?? null) : null,
    ]);
    if (seen.has(key)) duplicates += 1;
    else seen.add(key);
  }
  return duplicates;
}

export function dedupeRows(dataset) {
  const seen = new Set();
  const rows = [];
  const rowNumbers = [];
  const geometry = dataset.geometry ? [] : undefined;
  for (let index = 0; index < dataset.rows.length; index += 1) {
    const key = JSON.stringify([
      dataset.rows[index].map(canonicalValue),
      dataset.geometry ? canonicalValue(dataset.geometry[index] ?? null) : null,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(dataset.rows[index]);
    rowNumbers.push(dataset.rowNumbers[index]);
    if (geometry) geometry.push(dataset.geometry[index] ?? null);
  }
  const result = { ...dataset, rows, rowNumbers };
  if (geometry) result.geometry = geometry;
  return result;
}

export function geometryTypeOf(features) {
  const families = new Set();
  let hasGeometry = false;
  for (const feature of features) {
    const geometry = feature?.geometry ?? feature;
    if (!isGeometryObject(geometry)) continue;
    hasGeometry = true;
    families.add(geometryFamily(geometry.type));
  }
  if (!hasGeometry) return null;
  if (families.size === 1) return [...families][0];
  return 'geojson';
}

function propertiesFromGeoJsonFeatures(features) {
  const originalHeaders = [];
  const seen = new Set();
  for (const feature of features) {
    const properties = feature?.properties && typeof feature.properties === 'object' ? feature.properties : {};
    for (const key of Object.keys(properties)) {
      if (!seen.has(key)) {
        seen.add(key);
        originalHeaders.push(key);
      }
    }
    if (feature?.id !== undefined && feature?.id !== null && !seen.has('id')) {
      seen.add('id');
      originalHeaders.push('id');
    }
  }
  if (originalHeaders.length === 0) {
    originalHeaders.push('__title');
  }
  const headers = uniqueHeaders(originalHeaders);
  const rows = [];
  const geometry = [];
  const rowNumbers = [];
  features.forEach((feature, index) => {
    const properties = feature?.properties && typeof feature.properties === 'object' ? feature.properties : {};
    const values = headers.map((header, headerIndex) => {
      const original = originalHeaders[headerIndex];
      if (original === '__title') return `记录 ${index + 1}`;
      if (original === 'id') return feature.id ?? null;
      return normalizeCell(properties[original]);
    });
    const rowHasValues = values.some((value) => value !== null);
    const hasGeometry = feature?.geometry && isGeometryObject(feature.geometry);
    if (!rowHasValues && !hasGeometry) return;
    rows.push(values);
    geometry.push(hasGeometry ? feature.geometry : null);
    rowNumbers.push(index + 1);
  });
  const geometryType = geometryTypeOf(features.map((feature) => ({ geometry: feature?.geometry })));
  return { headers, rows, geometry, rowNumbers, geometryType };
}

function datasetFromFeatures(file, features, format, title, options = {}) {
  const built = propertiesFromGeoJsonFeatures(features);
  return {
    id: makeDatasetId({ file, format }, options.subkey || 'features'),
    format,
    title,
    ...(options.displayTitle ? { displayTitle: options.displayTitle } : {}),
    source: makeSource(file, format, options.geometryFamily ? { geometryFamily: options.geometryFamily } : {}),
    headers: built.headers,
    rows: built.rows,
    geometry: built.geometry,
    geometryType: built.geometryType,
    rowNumbers: built.rowNumbers,
    originalRows: built.rows.length,
    emptyRowsRemoved: 0,
    emptyColumnsRemoved: 0,
    duplicateRows: countDuplicateRows(built.rows, built.geometry),
    notes: options.notes || [],
  };
}

function friendlyGeoTitle(title, family) {
  if (/中国_省|省级/.test(title)) {
    if (family === 'polygon') return '中国省级行政区';
    if (family === 'linestring') return '省级境界线';
  }
  if (/中国_市|市级/.test(title)) {
    if (family === 'polygon') return '中国市级行政区';
    if (family === 'point') return '中国市级行政中心';
    if (family === 'linestring') return '市级境界线';
  }
  if (/中国_县|县级/.test(title)) {
    if (family === 'polygon') return '中国县级行政区';
    if (family === 'point') return '中国县级行政中心';
    if (family === 'linestring') return '县级境界线';
  }
  if (/境界线/.test(title) && family === 'linestring') return '省级境界线';
  return undefined;
}

function ringArea(ring) {
  let area = 0;
  for (let index = 0; index < ring.length - 1; index += 1) {
    const [x1, y1] = ring[index];
    const [x2, y2] = ring[index + 1];
    area += x1 * y2 - x2 * y1;
  }
  return area / 2;
}

function ringCentroid(ring) {
  const area = ringArea(ring);
  if (Math.abs(area) < 1e-12) {
    const points = ring.slice(0, -1);
    return [
      points.reduce((sum, point) => sum + point[0], 0) / Math.max(1, points.length),
      points.reduce((sum, point) => sum + point[1], 0) / Math.max(1, points.length),
    ];
  }
  let cx = 0;
  let cy = 0;
  for (let index = 0; index < ring.length - 1; index += 1) {
    const [x1, y1] = ring[index];
    const [x2, y2] = ring[index + 1];
    const cross = x1 * y2 - x2 * y1;
    cx += (x1 + x2) * cross;
    cy += (y1 + y2) * cross;
  }
  return [cx / (6 * area), cy / (6 * area)];
}

function pointInRing(point, ring) {
  if (!point || !Array.isArray(ring) || ring.length < 3) return false;
  const [x, y] = point;
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
    const [xi, yi] = ring[index];
    const [xj, yj] = ring[previous];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInPolygon(point, polygon) {
  const outer = polygon?.[0];
  if (!pointInRing(point, outer)) return false;
  return !(polygon || []).slice(1).some((hole) => pointInRing(point, hole));
}

function polygonArea(polygon) {
  const outer = Math.abs(ringArea(polygon?.[0] || []));
  const holes = (polygon || []).slice(1).reduce((sum, ring) => sum + Math.abs(ringArea(ring)), 0);
  return Math.max(0, outer - holes);
}

function distanceToSegmentSquared(px, py, ax, ay, bx, by) {
  let x = ax;
  let y = ay;
  let dx = bx - ax;
  let dy = by - ay;
  if (dx !== 0 || dy !== 0) {
    const t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = bx;
      y = by;
    } else if (t > 0) {
      x += dx * t;
      y += dy * t;
    }
  }
  dx = px - x;
  dy = py - y;
  return dx * dx + dy * dy;
}

function pointToPolygonDistance(point, polygon) {
  const [x, y] = point;
  let inside = false;
  let minDistanceSquared = Infinity;
  for (const ring of polygon || []) {
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
      const [ax, ay] = ring[previous];
      const [bx, by] = ring[index];
      if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
      minDistanceSquared = Math.min(
        minDistanceSquared,
        distanceToSegmentSquared(x, y, ax, ay, bx, by),
      );
    }
  }
  return (inside ? 1 : -1) * Math.sqrt(minDistanceSquared);
}

function scanlineInteriorPoint(polygon, minX, minY, maxX, maxY) {
  let best = null;
  let bestDistance = -Infinity;
  const steps = 64;
  for (let step = 0; step < steps; step += 1) {
    const y = minY + (maxY - minY) * ((step + 0.5) / steps);
    const crossings = [];
    for (const ring of polygon || []) {
      for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
        const [ax, ay] = ring[previous];
        const [bx, by] = ring[index];
        if ((ay > y) !== (by > y)) crossings.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
      }
    }
    crossings.sort((a, b) => a - b);
    for (let index = 0; index + 1 < crossings.length; index += 2) {
      const a = crossings[index];
      const b = crossings[index + 1];
      if (!(b > a)) continue;
      const point = [(a + b) / 2, y];
      if (!pointInPolygon(point, polygon)) continue;
      const distance = pointToPolygonDistance(point, polygon);
      if (distance > bestDistance) {
        best = point;
        bestDistance = distance;
      }
    }
  }
  return best;
}

function polygonInteriorPoint(polygon) {
  const outer = polygon?.[0] || [];
  if (outer.length < 4) return null;
  const centroid = ringCentroid(outer);
  if (pointInPolygon(centroid, polygon)) return centroid;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of outer) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (!(maxX > minX && maxY > minY)) return null;

  // The centroid of a concave polygon can fall outside it, and a centroid
  // inside the outer ring can still fall inside a hole.  The pole of
  // inaccessibility maximises the distance to the boundary while staying
  // inside the polygon.  Keep a scanline fallback as a final guard.
  const precision = Math.max(Math.min(maxX - minX, maxY - minY) / 100, 1e-9);
  const candidate = polylabel(polygon, precision);
  if (pointInPolygon(candidate, polygon)) return [candidate[0], candidate[1]];
  return scanlineInteriorPoint(polygon, minX, minY, maxX, maxY);
}

function representativePoint(geometry) {
  if (!geometry) return null;
  if (geometry.type === 'Point') return geometry.coordinates;
  if (geometry.type === 'MultiPoint') return geometry.coordinates?.[0] ?? null;
  if (geometry.type === 'Polygon') return polygonInteriorPoint(geometry.coordinates || []);
  if (geometry.type === 'MultiPolygon') {
    const polygons = geometry.coordinates || [];
    let best = null;
    let bestArea = 0;
    for (const polygon of polygons) {
      const area = polygonArea(polygon);
      if (area > bestArea) {
        bestArea = area;
        best = polygon;
      }
    }
    return best ? polygonInteriorPoint(best) : null;
  }
  return null;
}

function friendlyGeoLabelTitle(displayTitle, fallback) {
  if (displayTitle === '中国省级行政区') return '中国省级行政区标注';
  if (displayTitle === '中国市级行政区') return '中国市级行政区标注';
  if (displayTitle === '中国县级行政区') return '中国县级行政区标注';
  return displayTitle ? `${displayTitle}标注` : `${fallback}·标注`;
}

function featureCollectionDatasets(file, features, format = 'geojson') {
  const baseTitle = datasetTitle(file);
  const groups = new Map();
  for (const feature of features) {
    const family = geometryFamily(feature?.geometry?.type);
    if (!groups.has(family)) groups.set(family, []);
    groups.get(family).push(feature);
  }
  if (groups.size <= 1) {
    const family = groups.keys().next().value;
    const datasets = [datasetFromFeatures(file, features, format, baseTitle, {
      displayTitle: friendlyGeoTitle(baseTitle, family),
    })];
    if (family === 'polygon') {
      const labelFeatures = features.map((feature) => ({
        type: 'Feature',
        properties: feature.properties || {},
        geometry: { type: 'Point', coordinates: representativePoint(feature.geometry) },
      })).filter((feature) => feature.geometry.coordinates);
      const primary = datasets[0];
      datasets.push(datasetFromFeatures(file, labelFeatures, format, `${baseTitle} · 标注点`, {
        displayTitle: friendlyGeoLabelTitle(primary.displayTitle, baseTitle),
        geometryFamily: 'label-point',
        subkey: 'features:label-point',
        notes: [`已为 ${labelFeatures.length} 个面要素生成标注点。`],
      }));
    }
    return datasets;
  }
  const datasets = [];
  for (const [family, group] of groups) {
    const suffix = family === 'polygon' ? '面' : family === 'linestring' ? '线' : family === 'point' ? '点' : family;
    const displayTitle = friendlyGeoTitle(baseTitle, family);
    const primary = datasetFromFeatures(file, group, format, `${baseTitle} · ${suffix}`, {
      displayTitle,
      geometryFamily: family,
      subkey: `features:${family}`,
      notes: [`已按几何类型拆分 GeoJSON：${family}（${group.length} 个要素）。`],
    });
    datasets.push(primary);
    if (family === 'polygon') {
      const labelFeatures = group.map((feature) => ({
        type: 'Feature',
        properties: feature.properties || {},
        geometry: { type: 'Point', coordinates: representativePoint(feature.geometry) },
      })).filter((feature) => feature.geometry.coordinates);
      datasets.push(datasetFromFeatures(file, labelFeatures, format, `${baseTitle} · 标注点`, {
        displayTitle: friendlyGeoLabelTitle(displayTitle, baseTitle),
        geometryFamily: 'label-point',
        subkey: 'features:label-point',
        notes: [`已为 ${labelFeatures.length} 个面要素生成标注点。`],
      }));
    }
  }
  return datasets;
}

function jsonArrayDatasets(parsed, file) {
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return [];
    if (parsed.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))) {
      if (parsed.every((entry) => entry.type === 'Feature')) {
        return featureCollectionDatasets(file, parsed, 'geojson');
      }
      const headers = [];
      const seen = new Set();
      for (const entry of parsed) {
        for (const key of Object.keys(entry)) {
          if (!seen.has(key)) {
            seen.add(key);
            headers.push(key);
          }
        }
      }
      const rows = parsed.map((entry) => headers.map((key) => normalizeCell(entry[key])));
      return [{
        id: makeDatasetId({ file, format: 'json' }, '[]'),
        format: 'json',
        title: datasetTitle(file),
        source: makeSource(file, 'json', { jsonPath: [] }),
        headers: uniqueHeaders(headers),
        rows,
        rowNumbers: rows.map((_row, index) => index + 1),
        originalRows: rows.length,
        emptyRowsRemoved: 0,
        emptyColumnsRemoved: 0,
        duplicateRows: countDuplicateRows(rows),
        notes: [],
      }];
    }
    if (parsed.every((entry) => entry === null || entry === undefined || typeof entry !== 'object')) {
      const rows = parsed.map((entry) => [normalizeCell(entry)]);
      return [{
        id: makeDatasetId({ file, format: 'json' }, 'column'),
        format: 'json',
        title: datasetTitle(file),
        source: makeSource(file, 'json', { jsonPath: [] }),
        headers: ['值'],
        rows,
        rowNumbers: rows.map((_row, index) => index + 1),
        originalRows: rows.length,
        emptyRowsRemoved: 0,
        emptyColumnsRemoved: 0,
        duplicateRows: countDuplicateRows(rows),
        notes: [],
      }];
    }
    const parsedTable = parseTabularRows(tabular);
    return [{
      id: makeDatasetId({ file, format: 'json' }, '[]'),
      format: 'json',
      title: datasetTitle(file),
      source: makeSource(file, 'json', { jsonPath: [] }),
      ...parsedTable,
    }];
  }
  if (parsed && typeof parsed === 'object') {
    if (parsed.type === 'FeatureCollection' && Array.isArray(parsed.features)) {
      return featureCollectionDatasets(file, parsed.features, 'geojson');
    }
    if (parsed.type === 'Feature') {
      return featureCollectionDatasets(file, [parsed], 'geojson');
    }
    const datasets = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (!Array.isArray(value) || value.length === 0) continue;
      if (!value.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))) continue;
      const nested = jsonArrayDatasets(value, file);
      for (const dataset of nested) {
        const copy = {
          ...dataset,
          id: makeDatasetId({ file, format: 'json' }, key),
          title: datasetTitle(file, key),
          source: makeSource(file, 'json', { jsonPath: [key] }),
        };
        datasets.push(copy);
      }
    }
    if (datasets.length > 0) return datasets;
    const entries = Object.entries(parsed);
    if (entries.length > 0 && entries.every(([, value]) => value === null || typeof value !== 'object')) {
      const parsedTable = parseTabularRows([entries.map(([key]) => key), entries.map(([, value]) => value)], { headerIndex: 0 });
      return [{
        id: makeDatasetId({ file, format: 'json' }, 'object'),
        format: 'json',
        title: datasetTitle(file),
        source: makeSource(file, 'json', { jsonPath: [] }),
        ...parsedTable,
      }];
    }
  }
  return [];
}

function decodeDbfText(text) {
  return cleanText(typeof text === 'string' ? text : String(text ?? ''));
}

function friendlyShapefileTitle(name) {
  const stem = path.basename(name, path.extname(name)).toLowerCase();
  const point = /(^|[_-])(pts?|points?)([_-]|$)/.test(stem);
  const polygon = /(^|[_-])(pgn|polygons?|poly)([_-]|$)/.test(stem);
  const line = /(^|[_-])(lin|line|lines)([_-]|$)/.test(stem);
  if (point) {
    if (/(^|[_-])(twn|town|zhen)([_-]|$)/.test(stem)) return '镇';
    if (/(^|[_-])(cnty|cty|county|xian)([_-]|$)/.test(stem)) return '县';
    if (/(^|[_-])(pref|prefecture|fu)([_-]|$)/.test(stem)) return '府';
    if (/(^|[_-])(prov|province|sheng)([_-]|$)/.test(stem)) return '省';
  }
  if (polygon) {
    if (/(^|[_-])(lks|lake|lakes)([_-]|$)/.test(stem)) return '湖泊';
    if (/(^|[_-])(cnty|cty|county|xian)([_-]|$)/.test(stem)) return '县界';
    if (/(^|[_-])(pref|prefecture|fu)([_-]|$)/.test(stem)) return '府界';
    if (/(^|[_-])(prov|province|sheng)([_-]|$)/.test(stem)) return '省界';
  }
  if (/(^|[_-])(lks|lake|lakes)([_-]|$)/.test(stem)) return '湖泊';
  if (/(^|[_-])(rvr|river|rivers|riverways?)([_-]|$)/.test(stem)) return '河道';
  if (/(^|[_-])coast(line)?([_-]|$)/.test(stem)) return '海岸线';
  if (/(^|[_-])(route|road|roads)([_-]|$)/.test(stem) && line) return '路线';
  if (/(^|[_-])(station|stations|stn)([_-]|$)/.test(stem) && point) return '站点';
  return undefined;
}

function extractPrjName(prjText) {
  const match = String(prjText).match(/^\s*(?:PROJCS|GEOGCS)\["([^"]+)"/i);
  return match?.[1] ?? '未知坐标系';
}

function isWgs84Prj(prjText) {
  const text = String(prjText).trim();
  return /^GEOGCS\[/i.test(text) && /(WGS[_\s]?1984|WGS[_\s]?84|CRS:84)/i.test(text);
}

function transformCoordinateArray(value, converter) {
  if (!Array.isArray(value)) return value;
  if (typeof value[0] === 'number' && typeof value[1] === 'number') {
    const [lon, lat] = converter.forward([value[0], value[1]]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
      throw new InputError('坐标系转换产生了无效坐标，无法继续导入。');
    }
    return [Number(lon.toFixed(6)), Number(lat.toFixed(6)), ...value.slice(2)];
  }
  return value.map((item) => transformCoordinateArray(item, converter));
}

function transformGeometry(geometry, converter) {
  if (!geometry || typeof geometry !== 'object') return geometry;
  if (geometry.type === 'GeometryCollection') {
    return {
      ...geometry,
      geometries: (geometry.geometries ?? []).map((child) => transformGeometry(child, converter)),
    };
  }
  if (!Array.isArray(geometry.coordinates)) return geometry;
  return {
    ...geometry,
    coordinates: transformCoordinateArray(geometry.coordinates, converter),
  };
}

function transformShapefileFeatures(features, prjBuffer) {
  const prjText = prjBuffer ? Buffer.from(prjBuffer).toString('utf8').trim() : '';
  if (!prjText) {
    return { features, note: '未找到 .prj 文件，坐标按原始值导入。', crs: null };
  }
  if (isWgs84Prj(prjText)) {
    return { features, note: '坐标系已是 WGS84（EPSG:4326）。', crs: 'EPSG:4326' };
  }
  let converter;
  try {
    converter = proj4(prjText, 'EPSG:4326');
  } catch (error) {
    throw new InputError(`无法解析 Shapefile 的 .prj 坐标系（${error.message}）。`);
  }
  const name = extractPrjName(prjText);
  const transformed = features.map((feature) => {
    if (!feature?.geometry) return feature;
    return { ...feature, geometry: transformGeometry(feature.geometry, converter) };
  });
  return {
    features: transformed,
    note: `已将坐标系「${name}」转换到 WGS84（EPSG:4326）。`,
    crs: 'EPSG:4326',
  };
}

async function readShapefileData({
  shp,
  dbf,
  cpg,
  prj,
  source,
  idSource,
  idSubkey,
  title,
  displayTitle,
  hasDbf,
  extraNotes = [],
}) {
  const candidates = [];
  if (cpg) {
    const cpgText = cleanText(Buffer.from(cpg).toString('utf8'));
    if (cpgText) candidates.push(cpgText.trim());
  }
  candidates.push('utf-8', 'gbk');
  let selected = null;
  let lastError;
  for (const encoding of [...new Set(candidates)]) {
    try {
      const collection = await shapefile.read(shp, dbf ?? null, { encoding });
      const features = collection?.features ?? [];
      if (features.length === 0) continue;
      const text = JSON.stringify(features.slice(0, 200));
      if (text.includes('\uFFFD') && encoding !== 'gbk') continue;
      selected = { encoding, features };
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!selected) {
    throw new InputError(`无法读取 Shapefile：${source.file}${source.archiveEntry ? ` / ${source.archiveEntry}` : ''}${lastError ? `（${lastError.message}）` : ''}`);
  }
  const crs = transformShapefileFeatures(selected.features, prj);
  const built = propertiesFromGeoJsonFeatures(crs.features);
  const rows = built.rows;
  const headers = built.headers;
  const geometry = built.geometry;
  const geometryType = geometryTypeOf(crs.features.map((feature) => ({ geometry: feature.geometry })));
  const hasAttributes = headers.some((header) => header !== '__title');
  const finalSource = {
    ...source,
    encoding: selected.encoding,
    ...(crs.crs ? { crs: crs.crs } : {}),
  };
  return {
    id: makeDatasetId(idSource, idSubkey),
    format: 'shp',
    title,
    ...(displayTitle ? { displayTitle } : {}),
    source: finalSource,
    headers,
    rows,
    geometry,
    geometryType,
    rowNumbers: built.rowNumbers,
    originalRows: rows.length,
    emptyRowsRemoved: 0,
    emptyColumnsRemoved: 0,
    duplicateRows: countDuplicateRows(rows, geometry),
    notes: [
      hasDbf
        ? (hasAttributes ? '已读取 .dbf 属性表。' : '未读取到属性字段，已生成记录标题。')
        : '未找到同名 .dbf 文件，仅导入了几何数据。',
      crs.note,
      geometryType ? `几何类型：${geometryType}` : '',
      ...extraNotes,
    ].filter(Boolean),
  };
}

async function readOptionalFile(file) {
  try {
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

async function readShapefile(file) {
  const absolute = path.resolve(file);
  const shpPath = extension(absolute) === '.shp' ? absolute : `${absolute}.shp`;
  const base = shpPath.slice(0, -4);
  const [shp, dbf, cpg, prj] = await Promise.all([
    fs.readFile(shpPath),
    readOptionalFile(`${base}.dbf`),
    readOptionalFile(`${base}.cpg`),
    readOptionalFile(`${base}.prj`),
  ]);
  return readShapefileData({
    shp,
    dbf,
    cpg,
    prj,
    source: makeSource(shpPath, 'shp'),
    idSource: { file: shpPath, format: 'shp' },
    idSubkey: 'main',
    title: datasetTitle(shpPath),
    displayTitle: friendlyShapefileTitle(shpPath),
    hasDbf: Boolean(dbf),
  });
}

async function readZipFile(file) {
  const absolute = path.resolve(file);
  const stat = await fs.stat(absolute);
  if (stat.size > MAX_ZIP_BYTES) {
    throw new InputError(`ZIP 文件过大：${path.basename(absolute)}（${Math.round(stat.size / 1024 / 1024)} MB）。单个压缩包上限为 512 MB。`);
  }
  const buffer = await fs.readFile(absolute);
  let totalBytes = 0;
  let entries;
  try {
    entries = unzipSync(new Uint8Array(buffer), {
      filter: (info) => {
        const lower = info.name.replace(/\\/g, '/').toLowerCase();
        if (!SHAPEFILE_ARCHIVE_EXTENSIONS.has(extnameForArchive(lower))) return false;
        const size = Number(info.originalSize) || 0;
        if (size > MAX_ZIP_ENTRY_BYTES) {
          throw new InputError(`ZIP 内的文件过大：${info.name}。单个文件上限为 256 MB。`);
        }
        totalBytes += size;
        if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
          throw new InputError('ZIP 解压后的总大小超过 1 GB 上限。');
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(`无法读取 ZIP 压缩包：${absolute}（${error.message}）`);
  }
  const files = new Map();
  for (const [name, data] of Object.entries(entries)) {
    const normalized = name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.endsWith('/')) continue;
    files.set(normalized.toLowerCase(), { name: normalized, data });
  }
  const shpEntries = [...files.values()]
    .filter((entry) => entry.name.toLowerCase().endsWith('.shp'))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (shpEntries.length === 0) {
    throw new InputError(`ZIP 压缩包中没有找到 Shapefile（.shp）：${absolute}`);
  }
  const datasets = [];
  for (const shp of shpEntries) {
    const base = shp.name.slice(0, -4).toLowerCase();
    const dbf = files.get(`${base}.dbf`);
    const cpg = files.get(`${base}.cpg`);
    const prj = files.get(`${base}.prj`);
    const dataset = await readShapefileData({
      shp: shp.data,
      dbf: dbf?.data,
      cpg: cpg?.data,
      prj: prj?.data,
      source: makeSource(absolute, 'zip', { archiveEntry: shp.name }),
      idSource: { file: absolute, format: 'zip' },
      idSubkey: shp.name,
      title: path.basename(shp.name, path.extname(shp.name)),
      displayTitle: friendlyShapefileTitle(shp.name),
      hasDbf: Boolean(dbf),
      extraNotes: [`已从 ZIP 包读取：${shp.name}`],
    });
    datasets.push(dataset);
  }
  return datasets;
}

function extnameForArchive(name) {
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  if (dot <= slash) return '';
  return name.slice(dot);
}

async function readWorkbook(file) {
  const buffer = await fs.readFile(file);
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellNF: false, cellText: false });
  return workbook;
}

async function readXlsx(file) {
  const workbook = await readWorkbook(file);
  const datasets = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const rawRows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true, blankrows: true });
    if (rawRows.length === 0) continue;
    const parsed = parseTabularRows(rawRows);
    if (parsed.headers.length === 0) continue;
    const title = sheetName && !/^sheet\d*$/i.test(sheetName) ? sheetName : datasetTitle(file);
    datasets.push({
      id: makeDatasetId({ file, format: extension(file).slice(1) }, sheetName),
      format: extension(file).slice(1),
      title,
      source: makeSource(file, extension(file).slice(1), { sheet: sheetName }),
      ...parsed,
      notes: [],
    });
  }
  return datasets;
}

async function readCsv(file) {
  const buffer = await fs.readFile(file);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    text = iconv.decode(buffer, 'gbk');
  }
  const workbook = XLSX.read(text, { type: 'string', cellDates: true, cellNF: false, cellText: false });
  const datasets = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const rawRows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true, blankrows: true });
    if (rawRows.length === 0) continue;
    const parsed = parseTabularRows(rawRows);
    if (parsed.headers.length === 0) continue;
    datasets.push({
      id: makeDatasetId({ file, format: 'csv' }, sheetName),
      format: 'csv',
      title: datasetTitle(file),
      source: makeSource(file, 'csv', { sheet: sheetName }),
      ...parsed,
      notes: [],
    });
  }
  return datasets;
}

async function readSqlite(file) {
  const buffer = await fs.readFile(file);
  const SQL = await initSqlJs({ locateFile: (name) => (name.endsWith('.wasm') ? SQL_WASM : name) });
  const db = new SQL.Database(new Uint8Array(buffer));
  const datasets = [];
  try {
    const tablesQuery = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const tables = tablesQuery.length > 0 ? tablesQuery[0].values.map((row) => String(row[0])) : [];
    for (const table of tables) {
      const escaped = table.replace(/"/g, '""');
      const result = db.exec(`SELECT * FROM "${escaped}"`);
      if (result.length === 0) continue;
      const columns = result[0].columns;
      const values = result[0].values.map((row) => row.map((value) => {
        if (value instanceof Uint8Array) return null;
        return normalizeCell(value);
      }));
      datasets.push({
        id: makeDatasetId({ file, format: 'sqlite' }, table),
        format: 'sqlite',
        title: table,
        source: makeSource(file, 'sqlite', { table }),
        headers: uniqueHeaders(columns),
        rows: values,
        rowNumbers: values.map((_row, index) => index + 1),
        originalRows: values.length,
        emptyRowsRemoved: 0,
        emptyColumnsRemoved: 0,
        duplicateRows: countDuplicateRows(values),
        notes: ['SQLite 表中的二进制字段已留空。'],
      });
    }
  } finally {
    db.close();
  }
  if (datasets.length === 0) throw new InputError(`数据库中没有任何可导入的表：${file}`);
  return datasets;
}

async function extractDocxText(buffer) {
  const result = await mammoth.extractRawText({ buffer });
  return result.value ?? '';
}

async function extractDocxTables(file) {
  const buffer = await fs.readFile(file);
  const result = await mammoth.convertToHtml(
    { buffer },
    { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) },
  );
  const html = result.value ?? '';
  const tables = [];
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;
  while ((tableMatch = tableRe.exec(html)) !== null) {
    const rows = [];
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;
    while ((rowMatch = rowRe.exec(tableMatch[1])) !== null) {
      const cells = [];
      const cellRe = /<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi;
      let cellMatch;
      while ((cellMatch = cellRe.exec(rowMatch[1])) !== null) {
        cells.push(decodeHtmlText(cellMatch[2]));
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length > 0) tables.push(rows);
  }
  return tables;
}

function decodeHtmlText(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

async function readDocxDatasets(file) {
  const tables = await extractDocxTables(file);
  if (tables.length === 0) throw new InputError(`Word 文档中没有可导入的表格：${file}`);
  return tables.map((table, index) => {
    const parsed = parseTabularRows(table);
    return {
      id: makeDatasetId({ file, format: 'docx' }, `table-${index}`),
      format: 'docx',
      title: `${datasetTitle(file)} · 表格 ${index + 1}`,
      source: makeSource(file, 'docx', { tableIndex: index }),
      ...parsed,
      notes: [],
    };
  });
}

/**
 * Load every tabular dataset from a supported local data file.
 */
export async function loadDataFile(file) {
  const absolute = path.resolve(file);
  const ext = extension(absolute);
  if (!SUPPORTED_DATA_EXTENSIONS.has(ext)) {
    throw new InputError(`不支持的数据文件格式：${ext || '(无扩展名)'}。支持 ${[...SUPPORTED_DATA_EXTENSIONS].join('、')}。`);
  }
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch {
    throw new InputError(`找不到数据文件：${absolute}`);
  }
  if (!stat.isFile()) throw new InputError(`不是文件：${absolute}`);
  if (ext === '.xlsx' || ext === '.xls') return readXlsx(absolute);
  if (ext === '.csv') return readCsv(absolute);
  if (ext === '.json' || ext === '.geojson') {
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(absolute, 'utf8'));
    } catch (error) {
      throw new InputError(`JSON 解析失败：${absolute}（${error.message}）`);
    }
    const datasets = jsonArrayDatasets(parsed, absolute);
    if (datasets.length === 0) throw new InputError(`JSON 中没有找到可导入的记录数组：${absolute}`);
    if (ext === '.geojson') {
      for (const dataset of datasets) {
        if (dataset.format !== 'geojson') dataset.format = 'geojson';
      }
    }
    return datasets;
  }
  if (ext === '.shp') return [await readShapefile(absolute)];
  if (ext === '.zip') return readZipFile(absolute);
  if (ext === '.db' || ext === '.sqlite' || ext === '.sqlite3') return readSqlite(absolute);
  if (ext === '.docx') return readDocxDatasets(absolute);
  if (ext === '.ageeye') return readAgeeye(absolute);
  throw new InputError(`不支持的数据文件格式：${ext}`);
}

/** Match a stored source descriptor against a freshly loaded dataset. */
export function sourceMatches(source, dataset) {
  if (!source || !dataset) return false;
  if (source.file && dataset.source?.file && path.resolve(source.file) !== path.resolve(dataset.source.file)) return false;
  if (source.format && dataset.source?.format && source.format !== dataset.source.format) return false;
  for (const key of ['sheet', 'table', 'jsonPath', 'tableIndex', 'archiveEntry', 'geometryFamily', 'ageeyeLayer', 'ageeyeGeometry']) {
    if (source[key] === undefined) continue;
    if (JSON.stringify(source[key]) !== JSON.stringify(dataset.source?.[key])) return false;
  }
  return true;
}

export async function loadSourceDataset(source) {
  const datasets = await loadDataFile(source.file);
  const found = datasets.find((dataset) => sourceMatches(source, dataset));
  if (!found) {
    throw new InputError(`源数据已经变化，无法找到计划中引用的表：${path.basename(source.file)}${source.archiveEntry ? ` / ${source.archiveEntry}` : ''}${source.sheet ? ` / ${source.sheet}` : ''}${source.table ? ` / ${source.table}` : ''}`);
  }
  return found;
}

export async function loadDescriptionFile(file) {
  const absolute = path.resolve(file);
  const ext = extension(absolute);
  if (!DESCRIPTION_EXTENSIONS.has(ext)) {
    throw new InputError(`不支持的说明文件格式：${ext || '(无扩展名)'}。支持 ${[...DESCRIPTION_EXTENSIONS].join('、')}。`);
  }
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch {
    throw new InputError(`找不到说明文件：${absolute}`);
  }
  if (!stat.isFile()) throw new InputError(`不是文件：${absolute}`);
  if (ext === '.docx') {
    const buffer = await fs.readFile(absolute);
    const text = await extractDocxText(buffer);
    return { file: absolute, format: 'docx', text };
  }
  const text = await fs.readFile(absolute, 'utf8');
  return { file: absolute, format: ext.slice(1), text };
}

export function describeSource(source) {
  return {
    file: source.file,
    format: source.format,
    ...(source.sheet !== undefined ? { sheet: source.sheet } : {}),
    ...(source.table !== undefined ? { table: source.table } : {}),
    ...(source.jsonPath !== undefined ? { jsonPath: source.jsonPath } : {}),
    ...(source.tableIndex !== undefined ? { tableIndex: source.tableIndex } : {}),
    ...(source.archiveEntry !== undefined ? { archiveEntry: source.archiveEntry } : {}),
    ...(source.geometryFamily !== undefined ? { geometryFamily: source.geometryFamily } : {}),
    ...(source.ageeyeLayer !== undefined ? { ageeyeLayer: source.ageeyeLayer } : {}),
    ...(source.ageeyeGeometry !== undefined ? { ageeyeGeometry: source.ageeyeGeometry } : {}),
  };
}

export function dataFileFormatLabel(format) {
  switch (format) {
    case 'xlsx':
    case 'xls': return 'Excel 工作簿';
    case 'csv': return 'CSV';
    case 'json': return 'JSON';
    case 'geojson': return 'GeoJSON';
    case 'shp': return 'Shapefile';
    case 'zip': return 'ZIP 压缩包';
    case 'sqlite':
    case 'db': return 'SQLite 数据库';
    case 'docx': return 'Word 文档表格';
    case 'ageeye': return '地图书编辑器 .ageeye 工程';
    default: return format;
  }
}

export function isSupportedDataFile(file) {
  return SUPPORTED_DATA_EXTENSIONS.has(extension(file));
}

export function isSupportedDescriptionFile(file) {
  return DESCRIPTION_EXTENSIONS.has(extension(file));
}

export function cleanDatasetForPlan(dataset, options = {}) {
  const mode = options.dedupe ?? 'exact';
  let result = {
    ...dataset,
    headers: uniqueHeaders(dataset.headers),
    rows: dataset.rows.map((row) => row.map(normalizeCell)),
    rowNumbers: [...dataset.rowNumbers],
    emptyRowsRemoved: dataset.emptyRowsRemoved ?? 0,
    emptyColumnsRemoved: dataset.emptyColumnsRemoved ?? 0,
  };
  if (mode === 'exact') result = dedupeRows(result);
  return result;
}

export function geometryFromDatasetRow(dataset, index) {
  if (!dataset.geometry) return null;
  return dataset.geometry[index] ?? null;
}

export function datasetIdForFeatureSource(file, format) {
  return makeDatasetId({ file: path.resolve(file), format }, 'features');
}
