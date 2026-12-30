import {
  isGeometryObject,
  isValidFieldId,
  isValidTableId,
  LIMITS,
  slugify,
  truncateText,
  uniqueId,
  uniqueTitle,
} from './util.js';
import { InputError } from './errors.js';
import {
  inferColumn,
  makeDictionaryTable,
  suggestSchema,
  titleUsable,
  widgetForType,
} from './infer.js';
import { sourceMatches } from './data.js';

const FIELD_TYPES = new Set([
  'string', 'array', 'text', 'url', 'color', 'json', 'xml', 'int', 'float', 'year', 'date', 'datetime',
  'boolean', 'foreign', 'm2m', 'point', 'linestring', 'polygon', 'geojson', 'mark', 'image', 'video',
  'document', 'map', 'file',
]);
const RELATED_TYPES = new Set(['foreign', 'm2m']);
const GEOMETRY_TYPES = new Set(['point', 'linestring', 'polygon', 'geojson', 'mark']);
const ALLOWED_WIDGETS = {
  string: ['input', 'select'],
  array: ['tag', 'select'],
  text: ['editor'],
  url: ['input'],
  color: ['color'],
  json: ['editor'],
  xml: ['editor'],
  int: ['number'],
  float: ['number'],
  year: ['number'],
  date: ['date'],
  datetime: ['date'],
  boolean: ['toggle'],
  foreign: ['select'],
  m2m: ['select', 'cascade'],
  point: ['geometry'],
  linestring: ['geometry'],
  polygon: ['geometry'],
  geojson: ['geometry'],
  mark: ['geometry'],
  image: ['file'],
  video: ['file'],
  document: ['file'],
  map: ['file'],
  file: ['file'],
};

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function resolveHeader(dataset, name) {
  if (!dataset || name === undefined || name === null) return null;
  const target = String(name).trim();
  const exact = dataset.headers.findIndex((header) => header === target);
  if (exact >= 0) return { index: exact, header: dataset.headers[exact] };
  const trimmed = dataset.headers.findIndex((header) => header.trim() === target);
  if (trimmed >= 0) return { index: trimmed, header: dataset.headers[trimmed] };
  const lower = target.toLowerCase();
  const insensitive = dataset.headers.findIndex((header) => header.toLowerCase() === lower);
  if (insensitive >= 0) return { index: insensitive, header: dataset.headers[insensitive] };
  return null;
}

function normalizeOptions(value) {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
  if (typeof value === 'string') return value.split(/[,，、;；]/u).map((item) => item.trim()).filter(Boolean);
  return undefined;
}

function normalizeFieldInput(field) {
  if (typeof field === 'string') return { title: field, sourceColumn: field };
  if (!field || typeof field !== 'object') throw new InputError('字段定义必须是对象或字符串。');
  return { ...field };
}

function fieldSourceIndex(field) {
  return field.sourceIndex !== undefined && field.sourceIndex !== null ? field.sourceIndex : null;
}

function geometryValue(dataset, field, rowIndex, row) {
  if (field.geometry) return dataset.geometry ? dataset.geometry[rowIndex] : null;
  const index = fieldSourceIndex(field);
  if (index === null) return null;
  return row[index] ?? null;
}

function unwrapGeometry(value) {
  if (value && typeof value === 'object' && value.type === 'Feature' && value.geometry) return value.geometry;
  return value;
}

function collectCoordinates(geometry, coordinates) {
  if (!geometry || typeof geometry !== 'object') return;
  if (geometry.type === 'GeometryCollection') {
    for (const child of geometry.geometries ?? []) collectCoordinates(child, coordinates);
    return;
  }
  if (!Array.isArray(geometry.coordinates)) return;
  const visit = (value) => {
    if (!Array.isArray(value)) return;
    if (value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number') {
      coordinates.push([value[0], value[1]]);
      return;
    }
    for (const child of value) visit(child);
  };
  visit(geometry.coordinates);
}

function boundsFromTable(table, dataset) {
  if (!dataset) return null;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const geoFields = table.fields.filter((field) => GEOMETRY_TYPES.has(field.type));
  for (let rowIndex = 0; rowIndex < dataset.rows.length; rowIndex += 1) {
    const row = dataset.rows[rowIndex];
    for (const field of geoFields) {
      const value = unwrapGeometry(geometryValue(dataset, field, rowIndex, row));
      if (!isGeometryObject(value)) continue;
      const coordinates = [];
      collectCoordinates(value, coordinates);
      for (const [lon, lat] of coordinates) {
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        minLon = Math.min(minLon, lon);
        maxLon = Math.max(maxLon, lon);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
      }
    }
  }
  if (!Number.isFinite(minLon) || !Number.isFinite(minLat)) return null;
  if (minLon < -180 || maxLon > 180 || minLat < -90 || maxLat > 90) return null;
  return { minLon, maxLon, minLat, maxLat };
}

function zoomForBounds(bounds) {
  if (!bounds) return 5;
  const span = Math.max(bounds.maxLon - bounds.minLon, bounds.maxLat - bounds.minLat);
  if (span <= 0.005) return 15;
  if (span < 0.02) return 14;
  if (span < 0.05) return 13;
  if (span < 0.2) return 11;
  if (span < 0.5) return 10;
  if (span < 1) return 9;
  if (span < 2) return 8;
  if (span < 4) return 7;
  if (span < 8) return 6;
  if (span < 80) return 5;
  return 4;
}

function intervalVisible(minZoom, maxZoom) {
  const stops = [];
  if (minZoom <= 1) {
    if (maxZoom === null || maxZoom === undefined) return undefined;
    stops.push([1, true], [maxZoom, false]);
  } else {
    stops.push([1, false], [minZoom, true]);
    if (maxZoom !== null && maxZoom !== undefined) stops.push([maxZoom, false]);
  }
  return { type: 'interval', default: minZoom <= 1, stops };
}

function sizeStops(minZoom, start, endZoom, end) {
  if (endZoom <= minZoom) return { stops: [[minZoom, end]] };
  return { stops: [[minZoom, start], [endZoom, end]] };
}

function markerStyle(minZoom, color, minSize, maxSize, maxZoom = 15) {
  return [{
    filter: true,
    renderPlugin: {
      type: 'icon',
      dataConfig: { type: 'point' },
      sceneConfig: { collision: false, fading: false, depthFunc: 'always' },
    },
    symbol: [{
      visible: intervalVisible(minZoom, null),
      markerType: 'ellipse',
      markerHeight: sizeStops(minZoom, minSize, maxZoom, maxSize),
      markerWidth: sizeStops(minZoom, minSize, maxZoom, maxSize),
      markerFill: color,
      markerLineColor: '#000000',
      markerLineWidth: sizeStops(minZoom, 1, maxZoom, 3),
    }],
  }];
}

function labelStyle({ titleField, minZoom, maxZoom, color, startSize, endSize, dyStart, dyEnd, maxZoomLabel = 15, dataConfigType = 'point' }) {
  return {
    filter: true,
    renderPlugin: {
      type: 'text',
      dataConfig: { type: dataConfigType },
      sceneConfig: { collision: true, fading: true },
    },
    symbol: {
      ...(intervalVisible(minZoom, maxZoom) ? { visible: intervalVisible(minZoom, maxZoom) } : {}),
      textName: `{${titleField}}`,
      textFill: color,
      textFaceName: 'Microsoft YaHei,sans-serif',
      textHaloFill: '#FFFFFF',
      textHaloOpacity: 1,
      textHaloRadius: 0.5,
      textDy: sizeStops(minZoom, dyStart, maxZoomLabel, dyEnd),
      textSize: sizeStops(minZoom, startSize, maxZoomLabel, endSize),
    },
  };
}

function lineStyle({ minZoom, maxZoom, color, startWidth = 1, endWidth = 3, endZoom = 12, opacity = 0.9 }) {
  const visible = intervalVisible(minZoom, maxZoom);
  return {
    filter: true,
    renderPlugin: { type: 'line', dataConfig: { type: 'line' }, sceneConfig: {} },
    symbol: {
      ...(visible ? { visible } : {}),
      lineColor: color,
      lineWidth: sizeStops(minZoom, startWidth, endZoom, endWidth),
      lineJoin: 'round',
      lineCap: 'round',
      lineOpacity: opacity,
    },
  };
}

function fillStyle({ minZoom, maxZoom, color, opacity = 0.3 }) {
  const visible = intervalVisible(minZoom, maxZoom);
  return {
    filter: true,
    renderPlugin: { type: 'fill', dataConfig: { type: 'fill' }, sceneConfig: {} },
    symbol: {
      ...(visible ? { visible } : {}),
      polygonFill: color,
      polygonOpacity: opacity,
    },
  };
}

function riverLabelStyle(titleField, minZoom) {
  return {
    filter: true,
    renderPlugin: {
      type: 'text',
      dataConfig: { type: 'point' },
      sceneConfig: { collision: true, fading: true, depthFunc: 'always' },
    },
    symbol: {
      visible: intervalVisible(minZoom, null),
      textFaceName: 'Microsoft YaHei,sans-serif',
      textFill: '#057748',
      textName: `{${titleField}}`,
      textPlacement: 'line',
      mergeOnProperty: 'title',
      textHaloRadius: 1,
      textSize: sizeStops(minZoom, 9, 12, 12),
      textSpacing: 400,
    },
  };
}

function ageeyeSize(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && Array.isArray(value.stops) && value.stops.length > 0) return { stops: value.stops };
  return fallback;
}

function ageeyeVisible(symbol) {
  if (Array.isArray(symbol?.zoom) && symbol.zoom.length >= 2) {
    return intervalVisible(Number(symbol.zoom[0]), Number(symbol.zoom[1]));
  }
  return undefined;
}

function ageeyeLineDash(symbol) {
  if (symbol?.lineDasharray) return symbol.lineDasharray;
  if (symbol?.lineDashLength || symbol?.lineDashGap) {
    return [Number(symbol.lineDashLength) || 5, Number(symbol.lineDashGap) || 5];
  }
  if (symbol?.lineStyle === 'dashed' || /dashed/i.test(String(symbol?.linePreset || ''))) return [5, 5];
  return undefined;
}

function ageeyeLabel({ categoryField, titleField, filter, symbol, line = false, markerSize = 0 }) {
  const visible = ageeyeVisible(symbol);
  const color = symbol?.textFill || '#000000';
  const textSize = ageeyeSize(symbol?.textSize, 12);
  const sizeStops = typeof textSize === 'object' && Array.isArray(textSize.stops) ? textSize.stops : null;
  const representativeSize = sizeStops ? Number(sizeStops[0][1]) : (typeof textSize === 'number' ? textSize : 12);
  const orientation = Number(symbol?.textOrientation ?? 90);
  const textOffset = Number(symbol?.textOffset ?? 0.4);
  const radius = markerSize / 2;
  let alignment = {};
  let offset = { dx: 0, dy: 0 };
  if (!line && markerSize > 0) {
    if (Math.abs(orientation - 90) < 45) {
      alignment = { textHorizontalAlignment: 'left', textVerticalAlignment: 'middle' };
      offset = { dx: radius + textOffset * representativeSize, dy: 0 };
    } else if (Math.abs(orientation - 270) < 45) {
      alignment = { textHorizontalAlignment: 'right', textVerticalAlignment: 'middle' };
      offset = { dx: -(radius + textOffset * representativeSize), dy: 0 };
    } else if (Math.abs(orientation) < 45) {
      alignment = { textHorizontalAlignment: 'center', textVerticalAlignment: 'middle' };
      offset = { dx: 0, dy: -(radius + textOffset * representativeSize + representativeSize / 2) };
    } else {
      alignment = { textHorizontalAlignment: 'center', textVerticalAlignment: 'middle' };
      offset = { dx: 0, dy: radius + textOffset * representativeSize + representativeSize / 2 };
    }
  }
  return {
    filter,
    renderPlugin: {
      type: 'text',
      dataConfig: { type: 'point' },
      sceneConfig: { collision: true, fading: true, ...(line ? { depthFunc: 'always' } : {}) },
    },
    symbol: {
      ...(visible ? { visible } : {}),
      textName: `{${titleField}}`,
      textFill: color,
      textFaceName: symbol?.textFaceName || 'Microsoft YaHei,sans-serif',
      ...(symbol?.textWeight ? { textWeight: symbol.textWeight } : {}),
      textHaloFill: symbol?.textHaloFill || '#FFFFFF',
      textHaloOpacity: 1,
      textHaloRadius: symbol?.textHaloRadius ?? 0.5,
      textSize,
      ...(line ? { textPlacement: 'line', textSpacing: 400 } : alignment),
      ...(!line && markerSize > 0 ? { textDx: offset.dx, textDy: offset.dy } : {}),
    },
  };
}

function ageeyeLayerStyles({ table, dataset, field }) {
  const meta = dataset.ageeye;
  const categoryField = table.fields.find((item) => item.sourceColumn === meta.categoryHeader);
  const titleField = table.titleField || 'title';
  if (!categoryField) return null;
  const styles = [];
  const fields = [...new Set([categoryField.id, titleField])];

  for (const category of meta.categories) {
    const filter = ['==', categoryField.id, category.value];
    const symbol = category.symbol || {};
    if (meta.geometryFamily === 'point') {
      const marker = symbol.marker || 'icon-text';
      const showMarker = marker !== 'text';
      const showLabel = marker !== 'icon';
      const markerSize = showMarker ? Math.max(3, Math.min(6, Number(symbol.markerHeight) || 5)) : 0;
      if (showMarker) {
        styles.push({
          filter,
          renderPlugin: {
            type: 'icon',
            dataConfig: { type: 'point' },
            sceneConfig: { collision: false, fading: false, depthFunc: 'always' },
          },
          symbol: [{
            ...(ageeyeVisible(symbol) ? { visible: ageeyeVisible(symbol) } : {}),
            markerType: 'ellipse',
            markerHeight: markerSize,
            markerWidth: markerSize,
            markerFill: symbol.markerFill || '#333333',
            markerLineColor: symbol.markerLineColor || '#000000',
            markerLineWidth: symbol.markerLineWidth ?? 1,
          }],
        });
      }
      if (showLabel) {
        styles.push(ageeyeLabel({
          categoryField,
          titleField,
          filter,
          symbol: { ...symbol, zoom: symbol.zoom },
          markerSize,
        }));
      }
    } else if (meta.geometryFamily === 'linestring') {
      styles.push({
        filter,
        renderPlugin: { type: 'line', dataConfig: { type: 'line' }, sceneConfig: {} },
        symbol: {
          ...(ageeyeVisible(symbol) ? { visible: ageeyeVisible(symbol) } : {}),
          lineColor: symbol.lineColor || '#1e90ff',
          lineWidth: ageeyeSize(symbol.lineWidth, 2),
          lineOpacity: symbol.lineOpacity ?? 1,
          lineJoin: 'round',
          lineCap: 'round',
          ...(ageeyeLineDash(symbol) ? { lineDasharray: ageeyeLineDash(symbol) } : {}),
        },
      });
      if (symbol.textLabel) {
        styles.push(ageeyeLabel({ categoryField, titleField, filter, symbol, line: true }));
      }
    } else if (meta.geometryFamily === 'polygon') {
      styles.push({
        filter,
        renderPlugin: { type: 'line', dataConfig: { type: 'line' }, sceneConfig: {} },
        symbol: {
          ...(ageeyeVisible(symbol) ? { visible: ageeyeVisible(symbol) } : {}),
          lineColor: symbol.lineColor || '#1e90ff',
          lineWidth: ageeyeSize(symbol.lineWidth, 2),
          lineOpacity: symbol.lineOpacity ?? 1,
          lineJoin: 'round',
          lineCap: 'round',
          ...(ageeyeLineDash(symbol) ? { lineDasharray: ageeyeLineDash(symbol) } : {}),
        },
      });
      styles.push({
        filter,
        renderPlugin: { type: 'fill', dataConfig: { type: 'fill' }, sceneConfig: {} },
        symbol: {
          ...(ageeyeVisible(symbol) ? { visible: ageeyeVisible(symbol) } : {}),
          polygonFill: symbol.polygonFill || symbol.lineColor || '#1e90ff',
          polygonOpacity: symbol.polygonOpacity ?? 0.5,
        },
      });
      if (symbol.textLabel) {
        styles.push(ageeyeLabel({ categoryField, titleField, filter, symbol, line: true }));
      }
    }
  }
  return { style: styles, fields };
}

function pointThresholdByCount(count) {
  if (count <= 60) return 4;
  if (count <= 250) return 5;
  if (count <= 700) return 6.5;
  if (count <= 1800) return 8;
  if (count <= 3500) return 9;
  return 10;
}

function inferLayerRole(table, field, dataset) {
  const text = `${table.title} ${dataset?.displayTitle ?? ''} ${dataset?.title ?? ''} ${dataset?.source?.archiveEntry ?? ''} ${dataset?.source?.file ?? ''}`.toLowerCase();
  const point = field.type === 'point' || field.type === 'mark';
  const line = field.type === 'linestring';
  const polygon = field.type === 'polygon';
  if (/标注|注记|label/i.test(text) && point) {
    if (/省|province/.test(text)) return { kind: 'province-label', admin: 'province' };
    if (/县|county|cnty/.test(text)) return { kind: 'county-label', admin: 'county' };
    if (/市|city|府|prefecture/.test(text)) return { kind: 'prefecture-label', admin: 'prefecture' };
    return { kind: 'unknown-label' };
  }
  if (/(^|[\s_-])(twn|town)([\s_-]|$)|镇/.test(text) && point) return { kind: 'town-point', admin: 'town' };
  if (/(^|[\s_-])(cnty|cty|county)([\s_-]|$)|县/.test(text) && point) return { kind: 'county-point', admin: 'county' };
  if (/(^|[\s_-])(pref|prefecture|city)([\s_-]|$)|府|市/.test(text) && point) return { kind: 'prefecture-point', admin: 'prefecture' };
  if (/(^|[\s_-])(prov|province)([\s_-]|$)|省/.test(text) && point) return { kind: 'province-point', admin: 'province' };
  if (/(^|[\s_-])(lks|lake)([\s_-]|$)|湖/.test(text)) return { kind: 'lake' };
  if (/(^|[\s_-])(rvr|river)([\s_-]|$)|河/.test(text)) return { kind: 'river' };
  if (/(^|[\s_-])(coast|coastline)([\s_-]|$)|海岸/.test(text)) return { kind: 'coast' };
  if (/(^|[\s_-])(route|road)([\s_-]|$)|路线|道路/.test(text)) return { kind: 'route' };
  if (/(^|[\s_-])(station|stn)([\s_-]|$)|站点/.test(text)) return { kind: 'station' };
  if (/(^|[\s_-])(prov|province)([\s_-]|$)|省/.test(text) && (polygon || line)) return { kind: 'province-boundary', admin: 'province' };
  if (/(^|[\s_-])(pref|prefecture|city)([\s_-]|$)|府|市/.test(text) && (polygon || line)) return { kind: 'prefecture-boundary', admin: 'prefecture' };
  if (/(^|[\s_-])(cnty|cty|county)([\s_-]|$)|县/.test(text) && (polygon || line)) return { kind: 'county-boundary', admin: 'county' };
  if (/(^|[\s_-])(twn|town)([\s_-]|$)|镇/.test(text) && (polygon || line)) return { kind: 'town-boundary', admin: 'town' };
  if (point) return { kind: 'unknown-point' };
  if (line) return { kind: 'unknown-line' };
  if (polygon) return { kind: 'unknown-polygon' };
  return { kind: 'mixed' };
}

const MODERN_ADMIN_PALETTE = {
  province: { line: '#2563EB', fill: '#93C5FD', fillOpacity: 0.24, label: '#1D4ED8' },
  prefecture: { line: '#F97316', fill: '#FDBA74', fillOpacity: 0.19, label: '#C2410C' },
  county: { line: '#10B981', fill: '#6EE7B7', fillOpacity: 0.17, label: '#047857' },
  town: { line: '#DB2777', fill: '#F9A8D4', fillOpacity: 0.16, label: '#9D174D' },
};

const ROLE_PRIORITY = new Map([
  ['coast', 5],
  ['river', 10],
  ['route', 15],
  ['unknown-line', 18],
  ['lake', 20],
  ['province-boundary', 30],
  ['prefecture-boundary', 40],
  ['county-boundary', 50],
  ['town-boundary', 55],
  ['unknown-polygon', 60],
  ['mixed', 65],
  ['province-point', 70],
  ['prefecture-point', 80],
  ['county-point', 90],
  ['town-point', 100],
  ['station', 105],
  ['province-label', 106],
  ['prefecture-label', 107],
  ['county-label', 108],
  ['unknown-label', 109],
  ['unknown-point', 110],
]);

function styleForLayer({ table, field, dataset, role, theme = 'historical' }) {
  const titleField = table.titleField || 'title';
  const count = dataset?.rows?.length ?? 0;
  const mapTitle = titleField;
  const style = [];
  let fields = [];
  const modern = theme === 'modern-admin';
  const modernColors = modern ? MODERN_ADMIN_PALETTE[role.admin] : null;

  if (dataset?.ageeye?.categories?.length) {
    const ageeye = ageeyeLayerStyles({ table, dataset, field });
    if (ageeye) return ageeye;
  }

  if (role.kind === 'province-label' || role.kind === 'prefecture-label' || role.kind === 'county-label' || role.kind === 'unknown-label') {
    const isProvince = role.kind === 'province-label';
    const isCounty = role.kind === 'county-label';
    const color = modernColors?.label || (isProvince ? '#4a2f7a' : isCounty ? '#047857' : '#8B1A1A');
    style.push(labelStyle({
      titleField: mapTitle,
      minZoom: isProvince ? 3 : isCounty ? 8.5 : 6,
      maxZoom: isProvince ? 9 : 16,
      color,
      startSize: isProvince ? 9 : isCounty ? 7 : 8,
      endSize: isProvince ? 16 : isCounty ? 10 : 12,
      dyStart: 0,
      dyEnd: 0,
    }));
    fields = [titleField];
    return { style, fields };
  }

  if (role.kind === 'province-point' || role.kind === 'prefecture-point' || role.kind === 'county-point' || role.kind === 'town-point' || role.kind === 'station' || role.kind === 'unknown-point') {
    let markerMin;
    let labelMin;
    let labelMax;
    let markerColor = '#FF6666';
    let labelColor = '#333333';
    let startSize = 3;
    let endSize = 10;
    let labelStart = 10;
    let labelEnd = 14;
    if (role.kind === 'province-point') {
      markerMin = 5;
      labelMin = 1;
      labelMax = 9;
      labelColor = '#781e1e';
      startSize = 3;
      endSize = 22;
      labelStart = 9;
      labelEnd = 14;
    } else if (role.kind === 'prefecture-point') {
      markerMin = 6.5;
      labelMin = 6.5;
      labelColor = '#8B1A1A';
      startSize = 3;
      endSize = 18;
      labelStart = 11;
      labelEnd = 16;
    } else if (role.kind === 'county-point') {
      markerMin = 9;
      labelMin = 9;
      labelColor = '#000000';
      startSize = 4;
      endSize = 14;
      labelStart = 12;
      labelEnd = 14;
    } else if (role.kind === 'town-point') {
      markerMin = 10;
      labelMin = 10;
      markerColor = '#99ffff';
      labelColor = '#2f4f4f';
      startSize = 3;
      endSize = 12;
      labelStart = 10;
      labelEnd = 12;
    } else if (role.kind === 'station') {
      markerMin = 8;
      labelMin = 8;
      markerColor = '#f4a300';
      labelColor = '#5d4037';
    } else {
      markerMin = pointThresholdByCount(count);
      labelMin = markerMin;
      startSize = 2.5;
      endSize = 9;
    }
    if (modernColors) {
      markerColor = modernColors.line;
      labelColor = modernColors.label;
    }
    style.push(...markerStyle(markerMin, markerColor, startSize, endSize));
    style.push(labelStyle({
      titleField: mapTitle,
      minZoom: labelMin,
      maxZoom: labelMax,
      color: labelColor,
      startSize: labelStart,
      endSize: labelEnd,
      dyStart: -Math.max(8, labelStart - 2),
      dyEnd: -Math.max(12, labelEnd + 4),
    }));
    fields = [titleField];
  } else if (role.kind === 'province-boundary' || role.kind === 'prefecture-boundary' || role.kind === 'county-boundary' || role.kind === 'town-boundary' || role.kind === 'unknown-polygon' || role.kind === 'mixed' || role.kind === 'lake') {
    const isLake = role.kind === 'lake';
    let minZoom = 5;
    let fillMaxZoom = null;
    let lineColor = '#1e88e5';
    let fillColor = '#ffe6cc';
    let fillOpacity = 0.3;
    let lineMin = 5;
    if (role.kind === 'province-boundary') {
      minZoom = 1;
      fillMaxZoom = 6;
      lineColor = '#5050a3';
      fillColor = '#ffe6cc';
      fillOpacity = 0.3;
      lineMin = 1;
    } else if (role.kind === 'prefecture-boundary') {
      minZoom = 6;
      lineColor = '#bb0000';
      fillColor = '#ffe6cc';
      lineMin = 6;
    } else if (role.kind === 'county-boundary') {
      minZoom = 8.5;
      lineColor = '#c86b3c';
      fillColor = '#fff1d6';
      lineMin = 8.5;
    } else if (role.kind === 'town-boundary') {
      minZoom = 10;
      lineColor = '#a67c52';
      fillColor = '#fff8eb';
      lineMin = 10;
    } else if (isLake) {
      minZoom = 8;
      fillColor = '#009c9c';
      fillOpacity = 0.5;
    } else if (role.kind === 'unknown-polygon') {
      minZoom = 5;
      lineColor = '#2e7d32';
      fillColor = '#66bb6a';
      fillOpacity = 0.25;
      lineMin = 5;
    } else {
      minZoom = 5;
      lineColor = '#1e88e5';
      fillColor = '#90caf9';
      fillOpacity = 0.25;
      lineMin = 5;
    }
    if (modernColors) {
      lineColor = modernColors.line;
      fillColor = modernColors.fill;
      fillOpacity = modernColors.fillOpacity;
    }
    if (!isLake) {
      style.push(lineStyle({
        minZoom: lineMin,
        color: lineColor,
        startWidth: role.kind === 'province-boundary' ? 1 : 0.5,
        endWidth: role.kind === 'province-boundary' ? 5 : 3,
        endZoom: 12,
        opacity: 0.9,
      }));
    }
    style.push(fillStyle({ minZoom, maxZoom: fillMaxZoom, color: fillColor, opacity: fillOpacity }));
    fields = [];
  } else if (role.kind === 'river' || role.kind === 'coast' || role.kind === 'route' || role.kind === 'unknown-line') {
    const isRiver = role.kind === 'river';
    const isCoast = role.kind === 'coast';
    const isRoute = role.kind === 'route';
    const minZoom = isRiver ? 8 : isCoast ? 5 : isRoute ? 6 : 6;
    const color = isRiver ? '#009c9c' : isCoast ? '#1e88e5' : isRoute ? '#c86b3c' : '#5c6bc0';
    style.push(lineStyle({ minZoom, color, startWidth: 0.5, endWidth: isRiver ? 2.5 : 3, endZoom: 12, opacity: 0.9 }));
    if (isRiver) style.push(riverLabelStyle(titleField, minZoom));
    fields = isRiver ? [titleField] : [];
  } else {
    style.push(lineStyle({ minZoom: 5, color: '#1e88e5' }));
    style.push(fillStyle({ minZoom: 5, color: '#90caf9', opacity: 0.25 }));
    fields = [];
  }
  return { style, fields };
}

function mapBounds(tables, datasetsById, warnings) {
  let bounds = null;
  for (const table of tables) {
    const geometryFields = table.fields.filter((field) => GEOMETRY_TYPES.has(field.type));
    if (geometryFields.length === 0) continue;
    const dataset = table.sourceId ? datasetsById.get(table.sourceId) : null;
    const tableBounds = boundsFromTable(table, dataset);
    if (tableBounds === null && dataset?.geometry) {
      warnings.push(`表「${table.title}」的坐标可能不是经纬度，地图使用默认中心。`);
      continue;
    }
    if (!tableBounds) continue;
    if (!bounds) bounds = { ...tableBounds };
    else {
      bounds.minLon = Math.min(bounds.minLon, tableBounds.minLon);
      bounds.maxLon = Math.max(bounds.maxLon, tableBounds.maxLon);
      bounds.minLat = Math.min(bounds.minLat, tableBounds.minLat);
      bounds.maxLat = Math.max(bounds.maxLat, tableBounds.maxLat);
    }
  }
  return bounds;
}

function detectMapTheme(tables, datasetsById) {
  const parts = [];
  for (const table of tables) {
    parts.push(table.title || '');
    const dataset = table.sourceId ? datasetsById.get(table.sourceId) : null;
    if (dataset) parts.push(dataset.displayTitle || '', dataset.title || '', dataset.source?.file || '');
  }
  const text = parts.join(' ');
  if (/天地图|中国省级行政区|中国市级行政区|中国县级行政区|中国_省|中国_市|中国_县|modern[ _-]?admin/i.test(text)) return 'modern-admin';
  return 'historical';
}

function buildMaps(tables, datasetsById, warnings, options = {}) {
  const geometryTables = tables.filter((table) => table.fields.some((field) => GEOMETRY_TYPES.has(field.type)));
  if (geometryTables.length === 0) return [];
  const theme = options.theme || detectMapTheme(geometryTables, datasetsById);
  const ageeyeCollection = [...datasetsById.values()].find((dataset) => dataset.ageeye && dataset.collection)?.collection;
  const layers = [{
    id: 'street',
    display: true,
    type: 'raster-tile',
    tile: ageeyeCollection?.baseTile || 'tiandituTerrain',
    opacity: ageeyeCollection ? 0.6 : 0.5,
  }];
  const descriptors = [];
  for (const table of geometryTables) {
    const dataset = table.sourceId ? datasetsById.get(table.sourceId) : null;
    const geometryFields = table.fields.filter((field) => GEOMETRY_TYPES.has(field.type));
    for (const field of geometryFields) {
      const role = inferLayerRole(table, field, dataset);
      const { style, fields } = styleForLayer({ table, field, dataset, role, theme });
      descriptors.push({
        priority: ROLE_PRIORITY.get(role.kind) ?? 60,
        layer: {
          id: geometryFields.length === 1 ? table.id : `${table.id}_${field.id}`,
          display: true,
          type: 'geojson',
          table: table.id,
          geoField: field.id,
          fields,
          opacity: 1,
          style,
        },
      });
    }
  }
  descriptors.sort((a, b) => a.priority - b.priority);
  for (const descriptor of descriptors) layers.push(descriptor.layer);

  const allBounds = mapBounds(geometryTables, datasetsById, warnings);
  const pointTables = geometryTables.filter((table) => table.fields.some((field) => field.type === 'point' || field.type === 'mark'));
  const focusBounds = pointTables.length > 0 ? mapBounds(pointTables, datasetsById, []) : null;
  const bounds = focusBounds || allBounds;
  const computedCenter = bounds
    ? [Number(((bounds.minLon + bounds.maxLon) / 2).toFixed(6)), Number(((bounds.minLat + bounds.maxLat) / 2).toFixed(6))]
    : [108, 34];
  const computedZoom = focusBounds ? zoomForBounds(focusBounds) : (allBounds ? zoomForBounds(allBounds) : 5);
  const center = ageeyeCollection?.center || computedCenter;
  const zoom = ageeyeCollection?.zoom ?? computedZoom;
  let mapTitle = options.mapTitle || ageeyeCollection?.mapTitle;
  if (!mapTitle) {
    const baseTitle = options.bookTitle ? `${options.bookTitle}地图` : '数据地图';
    mapTitle = baseTitle;
  }
  mapTitle = truncateText(String(mapTitle).trim() || '数据地图', 80);
  return [{
    id: geometryTables[0].id,
    title: mapTitle,
    center,
    zoom,
    pitch: 0,
    bearing: 0,
    display: true,
    default: true,
    layers,
  }];
}

function cleanFieldForServer(field) {
  const result = {
    id: field.id,
    title: field.title,
    type: field.type,
    widget: field.widget,
  };
  if (field.hint !== undefined && field.hint !== null) result.hint = field.hint;
  if (field.required !== undefined) result.required = Boolean(field.required);
  if (field.unique !== undefined) result.unique = Boolean(field.unique);
  if (field.max_length !== undefined && field.max_length !== null) result.max_length = field.max_length;
  if (field.unit !== undefined && field.unit !== null) result.unit = field.unit;
  if (field.options !== undefined) result.options = field.options;
  if (field.minimap_zoom !== undefined && field.minimap_zoom !== null) result.minimap_zoom = field.minimap_zoom;
  if (RELATED_TYPES.has(field.type)) {
    result.table = field.table;
    if (field.book !== undefined) result.book = field.book;
  }
  if (field.related_mode) result.related_mode = field.related_mode;
  if (field.smooth !== undefined) result.smooth = Boolean(field.smooth);
  if (field.geometry_table) result.geometry_table = field.geometry_table;
  return result;
}

function cleanTableForServer(table) {
  return {
    id: table.id,
    title: table.title,
    description: table.description || '',
    fields: table.fields.map(cleanFieldForServer),
    is_view_permission: true,
    is_create_permission: true,
    is_update_permission: true,
    is_delete_permission: true,
    is_creator_view_permission: false,
    is_creator_update_permission: false,
    is_creator_delete_permission: false,
    is_commit_permission: false,
    is_commit_create_permission: false,
    is_commit_update_permission: false,
    title_field: table.titleField,
    unique_together: [],
    sort: ['-_add_date'],
    display: table.display || 'table',
  };
}

function allocateFieldId(field, usedIds, index) {
  if (field.id) {
    if (!isValidFieldId(field.id)) throw new InputError(`字段「${field.title || field.id}」的 ID「${field.id}」无效：必须以英文字母开头，只能包含英文字母、数字和单下划线，且不超过 16 个字符。`);
    if (usedIds.has(field.id)) throw new InputError(`同一张表中字段 ID「${field.id}」重复，请修改 schema。`);
    usedIds.add(field.id);
    return field.id;
  }
  const title = field.title || field.sourceColumn || `字段${index + 1}`;
  let base = slugify(title, { maxLength: LIMITS.fieldId, prefix: 'field' });
  if (base === 'description' && field.type !== 'text') base = 'description_text';
  const id = uniqueId(base, usedIds, LIMITS.fieldId, 'field');
  return id;
}

function finalizeFields(table, options) {
  const { datasetsById, warnings, notes } = options;
  const sourceDataset = table.sourceId ? datasetsById.get(table.sourceId) : null;
  const rawFields = (table.fields ?? []).map(normalizeFieldInput);
  const fields = [];
  let textCount = 0;

  if (rawFields.length === 0) {
    if (table.dictionary) {
      rawFields.push({ id: 'title', title: '名称', type: 'string', widget: 'input', required: true, unique: true });
    } else {
      rawFields.push({ id: 'title', title: '标题', type: 'string', widget: 'input' });
      if (sourceDataset) {
        rawFields[rawFields.length - 1].generated = 'rowNumber';
        warnings.push(`表「${table.title}」没有字段映射，已添加由行号生成的标题字段。`);
      }
    }
  }

  for (const raw of rawFields) {
    const field = { ...raw };
    delete field.sourceIndex;
    field.title = field.title ?? field.sourceColumn ?? field.id;
    if (!field.title) throw new InputError(`表「${table.title}」中有字段缺少名称和来源列。`);

    if (sourceDataset) {
      if (field.sourceColumn !== undefined && field.sourceColumn !== null) {
        const resolved = resolveHeader(sourceDataset, field.sourceColumn);
        if (resolved) {
          field.sourceColumn = resolved.header;
          field.sourceIndex = resolved.index;
        } else if (GEOMETRY_TYPES.has(field.type) && sourceDataset.geometry) {
          field.geometry = true;
          field.sourceIndex = null;
        } else {
          throw new InputError(`表「${table.title}」的字段「${field.title}」找不到来源列「${field.sourceColumn}」。可用列：${sourceDataset.headers.join('、')}`);
        }
      } else if (!field.generated && !GEOMETRY_TYPES.has(field.type)) {
        const byTitle = resolveHeader(sourceDataset, field.title);
        const byId = resolveHeader(sourceDataset, field.id);
        const resolved = byTitle || byId;
        if (resolved) {
          field.sourceColumn = resolved.header;
          field.sourceIndex = resolved.index;
        }
      }

      if (field.type === undefined || field.type === null) {
        if (field.sourceIndex !== undefined && field.sourceIndex !== null) {
          field.type = inferColumn(sourceDataset, field.sourceIndex).type;
        } else if (sourceDataset.geometry) {
          field.type = sourceDataset.geometryType || 'geojson';
        } else {
          field.type = 'string';
        }
      }
      if (!FIELD_TYPES.has(field.type)) throw new InputError(`字段「${field.title}」使用了不支持的类型：${field.type}`);
      if (GEOMETRY_TYPES.has(field.type) && (field.sourceIndex === undefined || field.sourceIndex === null)) {
        if (sourceDataset.geometry) {
          field.geometry = true;
          field.sourceIndex = null;
        } else {
          throw new InputError(`字段「${field.title}」声明为地理字段，但数据源没有几何列。`);
        }
      }
      if (!field.generated && !field.geometry && (field.sourceIndex === undefined || field.sourceIndex === null)) {
        throw new InputError(`字段「${field.title}」没有映射到数据源列。请提供 sourceColumn，或删除该字段。`);
      }
    } else {
      if (field.type === undefined || field.type === null) field.type = 'string';
      if (!FIELD_TYPES.has(field.type)) throw new InputError(`字段「${field.title}」使用了不支持的类型：${field.type}`);
      if (RELATED_TYPES.has(field.type)) throw new InputError(`空表或字典表「${table.title}」不能创建关联字段。`);
    }

    if (field.type === 'text') textCount += 1;
    const widgets = ALLOWED_WIDGETS[field.type] || ['input'];
    if (field.widget && !widgets.includes(field.widget)) {
      warnings.push(`字段「${field.title}」的输入控件「${field.widget}」不适用于 ${field.type}，已改用「${widgets[0]}」。`);
      field.widget = widgets[0];
    }
    field.widget = field.widget || widgetForType(field.type);
    if (field.options !== undefined) field.options = normalizeOptions(field.options);
    if (field.required !== undefined) field.required = Boolean(field.required);
    if (field.unique !== undefined) field.unique = Boolean(field.unique);
    fields.push(field);
  }

  if (textCount > 1) throw new InputError(`表「${table.title}」只能有一个富文本字段。请把其中一个字段改为 string。`);
  const textField = fields.find((field) => field.type === 'text');
  if (textField) {
    if (textField.id && textField.id !== 'description') {
      throw new InputError(`富文本字段的 ID 必须为 description，当前字段「${textField.title}」的 ID 是 ${textField.id}。`);
    }
    textField.id = 'description';
  }
  for (const field of fields) {
    if (field.type !== 'text' && field.id === 'description') {
      throw new InputError(`字段 ID description 只能用于富文本字段，但「${field.title}」的类型是 ${field.type}。`);
    }
  }

  if (sourceDataset?.geometry) {
    const hasGeometry = fields.some((field) => GEOMETRY_TYPES.has(field.type) && (field.geometry || field.sourceIndex !== undefined && field.sourceIndex !== null));
    if (!hasGeometry) {
      fields.push({
        title: '位置',
        type: sourceDataset.geometryType || 'geojson',
        widget: 'geometry',
        geometry: true,
      });
      notes.push(`表「${table.title}」检测到几何数据，已自动添加「位置」字段。`);
    }
  }

  let titleField = null;
  if (table.titleField) {
    titleField = fields.find((field) => field.id === table.titleField || field.title === table.titleField);
    if (!titleField) throw new InputError(`表「${table.title}」的 titleField 指向不存在的字段「${table.titleField}」。`);
  }
  if (!titleField) {
    titleField = fields.find((field) => field.id === 'title') || fields.find((field) => titleUsable(field.type));
  }
  if (!titleField) {
    titleField = {
      title: '标题',
      type: 'string',
      widget: 'input',
      id: 'title',
      generated: sourceDataset ? 'rowNumber' : undefined,
    };
    fields.unshift(titleField);
    warnings.push(`表「${table.title}」没有可用作标题的字段，已添加「标题」字段。`);
  }
  if (table.dictionary) {
    if (titleField.type !== 'string') {
      throw new InputError(`字典表「${table.title}」的标题字段「${titleField.title}」必须是 string 类型。`);
    }
    titleField.widget = 'input';
    titleField.required = true;
    titleField.unique = true;
  }
  if (!titleUsable(titleField.type)) {
    throw new InputError(`表「${table.title}」的标题字段「${titleField.title}」类型为 ${titleField.type}，不能用作标题。可用类型：string、int、float、url、color、date、year。`);
  }

  const usedIds = new Set();
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field.type === 'text') {
      if (usedIds.has('description')) throw new InputError(`表「${table.title}」的富文本字段 ID 冲突。`);
      field.id = 'description';
      usedIds.add('description');
    } else {
      field.id = allocateFieldId(field, usedIds, index);
      if (field.id === 'description' && field.type !== 'text') {
        field.id = uniqueId('description_text', usedIds, LIMITS.fieldId, 'field');
      }
    }
  }

  const usedTitles = new Set();
  for (const field of fields) {
    field.title = uniqueTitle(field.title, usedTitles, LIMITS.fieldTitle);
    if (field.type === 'text' && field.id !== 'description') {
      throw new InputError(`表「${table.title}」的富文本字段 ID 必须为 description。`);
    }
  }

  table.fields = fields;
  table.titleField = titleField.id;
  if (!table.titleField) throw new InputError(`表「${table.title}」缺少 titleField。`);
  return table;
}

/**
 * Finalize an inferred or user-provided schema. The result carries both the
 * internal mapping (sourceColumn/sourceIndex) and the server-facing structure.
 */
export function finalizeSchema(schemaInput, datasets, options = {}) {
  const datasetsById = new Map(datasets.map((dataset) => [dataset.id, dataset]));
  const notes = [];
  const warnings = [];
  const rawSchema = Array.isArray(schemaInput)
    ? { tables: schemaInput }
    : schemaInput && typeof schemaInput === 'object'
      ? schemaInput
      : null;
  const inferred = rawSchema && Array.isArray(rawSchema.tables) && rawSchema.tables.length > 0
    ? clone(rawSchema)
    : suggestSchema(datasets, options);
  if (!inferred || !Array.isArray(inferred.tables) || inferred.tables.length === 0) {
    throw new InputError('schema.tables 不能为空。');
  }
  if (Array.isArray(inferred.notes)) notes.push(...inferred.notes);

  const tables = inferred.tables.map((input, index) => {
    const table = clone(input);
    if (typeof table !== 'object' || table === null) throw new InputError(`schema.tables[${index}] 必须是对象。`);
    if (!table.title) table.title = table.sourceId ? datasetsById.get(table.sourceId)?.title : `表 ${index + 1}`;
    if (!table.title) table.title = `表 ${index + 1}`;
    if (table.fields !== undefined && !Array.isArray(table.fields)) throw new InputError(`表「${table.title}」的 fields 必须是数组。`);
    table.fields = table.fields ?? [];
    return table;
  });

  const usedTableIds = new Set();
  const usedTableTitles = new Set();
  for (const table of tables) {
    if (table.id === undefined || table.id === null || table.id === '') {
      table.id = uniqueId(slugify(table.title, { maxLength: LIMITS.tableId, prefix: 'table' }), usedTableIds, LIMITS.tableId, 'table');
    } else {
      if (!isValidTableId(table.id)) {
        throw new InputError(`表 ID「${table.id}」无效：必须以英文字母开头，只能包含英文字母、数字和单下划线，且不超过 32 个字符；edges、documents、structure 为保留名。`);
      }
      if (usedTableIds.has(table.id)) throw new InputError(`表 ID「${table.id}」重复，请修改 schema。`);
      usedTableIds.add(table.id);
    }
    let title = table.title;
    if (usedTableTitles.has(title)) {
      let n = 2;
      let candidate = `${title} (${n})`;
      while (usedTableTitles.has(candidate)) {
        n += 1;
        candidate = `${title} (${n})`;
      }
      warnings.push(`表名称「${title}」重复，已改为「${candidate}」。`);
      title = candidate;
    }
    usedTableTitles.add(title);
    table.title = title;
    if (table.source && !table.sourceId) {
      const found = datasets.find((dataset) => sourceMatches(table.source, dataset));
      if (!found) throw new InputError(`表「${table.title}」的 source 参数找不到对应的数据表。`);
      table.sourceId = found.id;
    }
    if (table.sourceId && !datasetsById.has(table.sourceId)) {
      throw new InputError(`表「${table.title}」的 sourceId「${table.sourceId}」不存在。请使用 ditushu_inspect 返回的 sourceId。`);
    }
    table.dictionary = table.dictionary === true;
    table.sourceId = table.sourceId || null;
  }

  const byId = () => new Map(tables.map((table) => [table.id, table]));
  let tableMap = byId();
  const targetIds = new Map();
  for (const table of tables) {
    for (const rawField of table.fields) {
      const field = typeof rawField === 'string' ? { title: rawField, sourceColumn: rawField } : rawField;
      if (!field || typeof field !== 'object') continue;
      if (RELATED_TYPES.has(field.type)) {
        if (!field.table) throw new InputError(`表「${table.title}」的关联字段「${field.title || field.id}」缺少目标表 table。`);
        if (field.book) {
          if (!options.allowCrossBook) throw new InputError(`表「${table.title}」的字段「${field.title || field.id}」设置了跨知识库关联，当前版本仅支持同一知识库内的关联。`);
          if (!isValidTableId(field.table)) throw new InputError(`关联字段「${field.title || field.id}」的目标表 ID「${field.table}」无效。`);
          continue;
        }
        if (!isValidTableId(field.table)) throw new InputError(`关联字段「${field.title || field.id}」的目标表 ID「${field.table}」无效。`);
        targetIds.set(field.table, field.tableTitle || field.title || field.table);
      }
    }
  }
  for (const [targetId, title] of targetIds) {
    let target = tableMap.get(targetId);
    if (!target) {
      target = makeDictionaryTable(targetId, title);
      target.dictionary = true;
      tables.push(target);
      tableMap = byId();
      notes.push(`已为关联字段自动创建字典表「${target.title}」。`);
    } else if (target.sourceId) {
      if (!options.allowDataTargets) throw new InputError(`关联字段的目标表「${target.title}」绑定了数据源；当前版本要求关联目标是没有数据源的字典表。`);
    } else {
      target.dictionary = true;
    }
  }

  const unassigned = tables.filter((table) => !table.sourceId && !table.dictionary);
  if (unassigned.length > 0) {
    if (datasets.length === 1 && unassigned.length === 1) {
      unassigned[0].sourceId = datasets[0].id;
      notes.push(`表「${unassigned[0].title}」未指定 sourceId，已使用唯一数据源。`);
    } else {
      throw new InputError(`有 ${unassigned.length} 张表没有指定数据源：${unassigned.map((table) => table.title).join('、')}。请为每张表提供 sourceId，或使用 ditushu_inspect 生成的 schema。`);
    }
  }

  for (const table of tables) {
    finalizeFields(table, { datasetsById, notes, warnings });
  }

  const serverTables = tables.map(cleanTableForServer);
  const maps = buildMaps(tables, datasetsById, warnings, options);
  const structure = {
    tables: serverTables,
    edges: [],
    maps,
    ui: {
      display: 'mix',
      side: false,
      right: maps.length > 0 ? 'map' : 'content',
      theme: 'default',
    },
  };

  for (const table of tables) {
    table.sourceId = table.sourceId || null;
  }

  return {
    schema: { tables },
    structure,
    notes,
    warnings,
  };
}
