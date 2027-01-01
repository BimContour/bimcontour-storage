// Business logic of BimContour Storage: upload sessions, immutable model versions,
// data rows and optional viewer geometry. No Tangl Cloud dependencies.
import { packVersion, legacyPage } from './geometry.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STORAGE, UPLOADS_DIR } from './config.mjs';
import { getDb } from './db.mjs';
import { ApiError, badRequest, conflict, notFound } from './errors.mjs';
import { createLogger } from './log.mjs';

const log = createLogger('store');

export const PROTOCOL_VERSION = 1;

const BASE_COLUMNS = new Set([
  'Id', 'Guid', 'Name', 'Type', 'ElementGuid', 'Category',
  'ElNum', 'ModelId', 'ModelName', 'ModelVersionId', 'IsRef',
]);
const MAX_CHUNK_INDEX = 1_000_000;
const TEXT_LIMIT = 1024;

const nowIso = () => new Date().toISOString();
const db = () => getDb();
const parseJson = (text, fallback) => {
  try { return text ? JSON.parse(text) : fallback; } catch { return fallback; }
};

function cleanText(value, max = TEXT_LIMIT) {
  if (value === undefined || value === null) return '';
  const text = String(value).trim();
  return text.length > max ? text.slice(0, max) : text;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function toNumberLoose(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(',', '.');
  if (!normalized) return null;
  const number = Number(normalized);
  return Number.isFinite(number) ? number : null;
}

// ---------------------------------------------------------------------------
// Optional upload authorization
// ---------------------------------------------------------------------------
function secretEquals(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * If BIMCONTOUR_STORAGE_TOKEN is configured, upload endpoints require
 * Authorization: Bearer <token> (or X-Api-Key). Without it local uploads are open.
 */
export function requireUploadAuth(req) {
  const expected = STORAGE.uploadToken;
  if (!expected) return;
  const headers = req?.headers || {};
  const auth = String(headers.authorization || '');
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  const given = bearer ? bearer[1].trim() : String(headers['x-api-key'] || '').trim();
  if (!secretEquals(given, expected)) {
    throw new ApiError(401, 'upload_unauthorized', 'Неверный или отсутствующий токен выгрузки BimContour Storage');
  }
}

// ---------------------------------------------------------------------------
// Staging files and row helpers
// ---------------------------------------------------------------------------
function exportDir(versionId) {
  return path.join(UPLOADS_DIR, versionId);
}

function chunkPath(versionId, index) {
  return path.join(exportDir(versionId), `chunk-${String(index).padStart(6, '0')}.json`);
}

function removeExportDir(versionId) {
  try {
    fs.rmSync(exportDir(versionId), { recursive: true, force: true });
  } catch (error) {
    log.warn('не удалось удалить staging-каталог выгрузки', { versionId, error: error.message });
  }
}

function versionRow(versionId) {
  return db().prepare('SELECT * FROM versions WHERE version_id = ?').get(String(versionId));
}

function modelRow(modelId) {
  return db().prepare('SELECT * FROM models WHERE model_id = ?').get(String(modelId));
}

function requireExport(exportId) {
  const row = versionRow(exportId);
  if (!row) throw notFound('export_not_found', `Выгрузка не найдена: ${exportId}`);
  return row;
}

function exportStatus(row) {
  const model = modelRow(row.model_id);
  return {
    exportId: row.version_id,
    versionId: row.version_id,
    state: row.state,
    modelId: row.model_id,
    modelName: model?.name ?? null,
    versionIndex: row.version_index ?? null,
    chunks: row.uploaded_chunks,
    rows: row.uploaded_rows,
    elements: row.elements,
    fields: row.fields,
    geometryElements: row.geometry_elements ?? 0,
    date: row.date ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? null,
    error: row.error ?? null,
  };
}

// ---------------------------------------------------------------------------
// Upload session: create / chunks / geometry / complete / abort
// ---------------------------------------------------------------------------
/**
 * Opens a new version draft. externalId (Revit ProjectGuid) identifies the model:
 * a repeated export of the same project adds the next version of the same model.
 */
export function createExport(body = {}) {
  if (!isPlainObject(body)) throw badRequest('bad_request', 'Тело запроса должно быть JSON-объектом');
  const modelIn = isPlainObject(body.model) ? body.model : {};
  const name = cleanText(modelIn.name, 500);
  if (!name) throw badRequest('bad_request', 'Поле model.name обязательно');
  const externalId = cleanText(modelIn.externalId, 512) || null;
  const metadata = {
    model: modelIn,
    version: isPlainObject(body.version) ? body.version : {},
    document: isPlainObject(body.document) ? body.document : {},
    client: isPlainObject(body.client) ? body.client : {},
    schemaVersion: body.schemaVersion ?? PROTOCOL_VERSION,
  };
  const metadataJson = JSON.stringify(metadata);
  if (metadataJson.length > 64 * 1024) {
    throw badRequest('bad_request', 'Слишком большой блок метаданных выгрузки (максимум 64 КБ)');
  }

  const d = db();
  const now = nowIso();
  const model = externalId
    ? d.prepare('SELECT * FROM models WHERE external_id = ?').get(externalId)
    : null;
  let modelId;
  if (model) {
    modelId = model.model_id;
    d.prepare('UPDATE models SET name = ?, data_json = ?, updated_at = ? WHERE model_id = ?')
      .run(name, JSON.stringify({ ...modelIn, externalId }), now, modelId);
  } else {
    modelId = `bc-${crypto.randomUUID()}`;
    d.prepare(`INSERT INTO models(model_id, external_id, name, data_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(modelId, externalId, name, JSON.stringify({ ...modelIn, externalId }), now, now);
  }
  const versionId = `bcv-${crypto.randomUUID()}`;
  d.prepare(`INSERT INTO versions(version_id, model_id, version_index, state, date,
      created_at, updated_at, metadata_json, uploaded_chunks, uploaded_rows)
    VALUES (?, ?, NULL, 'uploading', ?, ?, ?, ?, 0, 0)`)
    .run(versionId, modelId, now, now, now, metadataJson);
  log.info('начата выгрузка', { exportId: versionId, modelId, modelName: name });
  return { ...exportStatus(versionRow(versionId)), modelName: name };
}

function validateChunkRows(rows) {
  if (!Array.isArray(rows)) throw badRequest('bad_request', 'Поле rows должно быть массивом');
  if (!rows.length) throw badRequest('bad_request', 'Порция не может быть пустой');
  if (rows.length > STORAGE.maxChunkRows) {
    throw badRequest('chunk_too_large', `В порции ${rows.length} строк, максимум ${STORAGE.maxChunkRows}`);
  }
  const seen = new Set();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isPlainObject(row)) throw badRequest('invalid_row', `rows[${i}]: строка должна быть объектом`);
    const guid = cleanText(row.Guid, 512);
    if (!guid) throw badRequest('invalid_row', `rows[${i}]: пустой Guid`);
    if (seen.has(guid)) throw badRequest('invalid_row', `rows[${i}]: дубликат Guid в порции: ${guid}`);
    if (toNumberLoose(row.ElNum) === null) throw badRequest('invalid_row', `rows[${i}]: ElNum должен быть числом`);
    seen.add(guid);
  }
}

/**
 * Accepts one rows chunk. Repeating the same index before completion replaces the chunk
 * idempotently, so a client may safely retry after a lost response.
 */
export function putChunk(exportId, indexRaw, body = {}) {
  const version = requireExport(exportId);
  if (version.state === 'completed') {
    throw conflict('export_completed', `Выгрузка ${exportId} уже завершена и не принимает порции`);
  }
  if (version.state !== 'uploading') {
    throw conflict('export_closed', `Выгрузка ${exportId} в состоянии ${version.state} не принимает порции`);
  }
  const index = Number(indexRaw);
  if (!Number.isInteger(index) || index < 0 || index >= MAX_CHUNK_INDEX) {
    throw badRequest('bad_chunk_index', 'Индекс порции должен быть целым неотрицательным числом');
  }
  const rows = Array.isArray(body) ? body : body?.rows;
  validateChunkRows(rows);

  const d = db();
  const existing = d.prepare('SELECT rows FROM upload_chunks WHERE version_id = ? AND chunk_index = ?')
    .get(version.version_id, index);
  const nextRows = version.uploaded_rows - (existing?.rows || 0) + rows.length;
  if (nextRows > STORAGE.maxExportRows) {
    throw conflict('export_too_large', `Выгрузка превышает лимит ${STORAGE.maxExportRows} строк`);
  }

  const dir = exportDir(version.version_id);
  fs.mkdirSync(dir, { recursive: true });
  const target = chunkPath(version.version_id, index);
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  const payload = JSON.stringify(rows);
  fs.writeFileSync(temp, payload, 'utf8');
  fs.renameSync(temp, target);

  const now = nowIso();
  d.transaction(() => {
    d.prepare(`INSERT INTO upload_chunks(version_id, chunk_index, rows, bytes, received_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(version_id, chunk_index) DO UPDATE SET
        rows = excluded.rows, bytes = excluded.bytes, received_at = excluded.received_at`)
      .run(version.version_id, index, rows.length, Buffer.byteLength(payload), now);
    const agg = d.prepare(`SELECT COUNT(*) AS chunks, COALESCE(SUM(rows), 0) AS rows
      FROM upload_chunks WHERE version_id = ?`).get(version.version_id);
    d.prepare('UPDATE versions SET uploaded_chunks = ?, uploaded_rows = ?, updated_at = ? WHERE version_id = ?')
      .run(agg.chunks, agg.rows, now, version.version_id);
  })();
  return {
    exportId: version.version_id,
    versionId: version.version_id,
    index,
    rows: rows.length,
    totalRows: nextRows,
    chunks: d.prepare('SELECT COUNT(*) AS n FROM upload_chunks WHERE version_id = ?').get(version.version_id).n,
    state: 'uploading',
  };
}

function validateBounds(bounds, position) {
  if (!isPlainObject(bounds)) throw badRequest('invalid_geometry', `${position}: bounds должен быть объектом {min,max}`);
  for (const side of ['min', 'max']) {
    const point = bounds[side];
    if (!Array.isArray(point) || point.length !== 3 || !point.every(isFiniteNumber)) {
      throw badRequest('invalid_geometry', `${position}: bounds.${side} должен быть массивом из трёх чисел`);
    }
  }
  for (let axis = 0; axis < 3; axis++) {
    if (bounds.min[axis] > bounds.max[axis]) {
      throw badRequest('invalid_geometry', `${position}: bounds.min[${axis}] больше bounds.max[${axis}]`);
    }
  }
  return { min: [...bounds.min], max: [...bounds.max] };
}

function validateGeometryItem(item, index) {
  const position = `items[${index}]`;
  if (!isPlainObject(item)) throw badRequest('invalid_geometry', `${position}: элемент должен быть объектом`);
  const guid = cleanText(item.guid ?? item.Guid, 512);
  if (!guid) throw badRequest('invalid_geometry', `${position}: пустой guid`);
  const normalized = { guid };
  let triangles = 0;
  let hasShape = false;

  if (item.positions !== undefined) {
    const positions = item.positions;
    if (!Array.isArray(positions) || positions.length < 9 || positions.length % 3 !== 0
      || positions.length > 3 * 450_000 || !positions.every(value => isFiniteNumber(value) && Number.isFinite(Math.fround(value)))) {
      throw badRequest('invalid_geometry', `${position}: positions должен быть массивом чисел, кратно 3 (не более 450000 вершин)`);
    }
    normalized.positions = positions;
    hasShape = true;
    triangles = Math.floor(positions.length / 9);
    if (item.indices !== undefined) {
      const indices = item.indices;
      const vertexCount = positions.length / 3;
      if (!Array.isArray(indices) || indices.length % 3 !== 0
        || !indices.every((value) => Number.isInteger(value) && value >= 0 && value < vertexCount)) {
        throw badRequest('invalid_geometry', `${position}: indices должен быть массивом неотрицательных индексов вершин (кратно 3)`);
      }
      normalized.indices = indices;
      triangles = Math.floor(indices.length / 3);
    }
  }
  if (item.bounds !== undefined) {
    normalized.bounds = validateBounds(item.bounds, position);
    hasShape = true;
    if (triangles === 0) triangles = 12;
  }
  if (!hasShape) {
    throw badRequest('invalid_geometry', `${position}: нужен positions (меш) или bounds (габаритный параллелепипед)`);
  }
  return { guid, dataJson: JSON.stringify(normalized), triangles };
}

/**
 * Accepts a batch of viewer geometry keyed by the element Guid. Mesh coordinates or bounds
 * are in metres. Geometry is optional: a version may contain only BI rows.
 */
export function putGeometry(exportId, body = {}) {
  const version = requireExport(exportId);
  if (version.state === 'completed') {
    throw conflict('export_completed', `Выгрузка ${exportId} уже завершена и не принимает геометрию`);
  }
  if (version.state !== 'uploading') {
    throw conflict('export_closed', `Выгрузка ${exportId} в состоянии ${version.state} не принимает геометрию`);
  }
  const items = Array.isArray(body) ? body : body?.items;
  if (!Array.isArray(items) || !items.length) throw badRequest('invalid_geometry', 'Поле items должно быть непустым массивом');
  if (items.length > STORAGE.maxGeometryItems) {
    throw badRequest('geometry_batch_too_large', `В порции ${items.length} элементов геометрии, максимум ${STORAGE.maxGeometryItems}`);
  }
  const normalized = items.map(validateGeometryItem);
  const d = db();
  const now = nowIso();
  const upsert = d.prepare(`INSERT INTO version_geometry(version_id, guid, data_json, triangles, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(version_id, guid) DO UPDATE SET
      data_json = excluded.data_json, triangles = excluded.triangles, created_at = excluded.created_at`);
  d.transaction(() => {
    for (const item of normalized) {
      upsert.run(version.version_id, item.guid, item.dataJson, item.triangles, now);
    }
    const count = d.prepare('SELECT COUNT(*) AS n FROM version_geometry WHERE version_id = ?').get(version.version_id).n;
    d.prepare('UPDATE versions SET geometry_elements = ?, updated_at = ? WHERE version_id = ?')
      .run(count, now, version.version_id);
  })();
  const geometryElements = d.prepare('SELECT COUNT(*) AS n FROM version_geometry WHERE version_id = ?').get(version.version_id).n;
  return { exportId: version.version_id, versionId: version.version_id, received: normalized.length, geometryElements, state: 'uploading' };
}

/** Public state of an upload session. */
export function getExport(exportId) {
  return exportStatus(requireExport(exportId));
}

/**
 * Publishes the uploaded version: checks contiguous chunks, imports rows into
 * version_elements, assigns the next version index and makes the version visible.
 */
export function completeExport(exportId, body = {}) {
  let version = requireExport(exportId);
  if (version.state === 'completed') return exportStatus(version);
  if (version.state !== 'uploading') {
    throw conflict('export_closed', `Выгрузка ${exportId} в состоянии ${version.state} не может быть завершена`);
  }
  const d = db();
  const chunks = d.prepare('SELECT chunk_index, rows FROM upload_chunks WHERE version_id = ? ORDER BY chunk_index')
    .all(version.version_id);
  const hasRows = chunks.length > 0;
  if (!hasRows && !version.geometry_elements) {
    throw badRequest('empty_export', 'Не загружено ни одной строки и ни одного элемента геометрии');
  }
  const indices = chunks.map((chunk) => chunk.chunk_index);
  const missed = [];
  for (let i = 0; i < chunks.length; i++) {
    if (indices[i] !== i) missed.push(i);
  }
  if (hasRows && (missed.length || indices[indices.length - 1] !== chunks.length - 1)) {
    throw conflict('upload_incomplete', 'Порции загружены не подряд: завершение невозможно', {
      received: indices,
      missing: missed,
    });
  }
  const uploadedRows = chunks.reduce((sum, chunk) => sum + chunk.rows, 0);
  if (body?.chunks !== undefined && Number(body.chunks) !== chunks.length) {
    throw badRequest('count_mismatch', `Клиент сообщил ${body.chunks} порций, на сервере ${chunks.length}`);
  }
  if (body?.elementCount !== undefined && Number(body.elementCount) !== uploadedRows) {
    throw badRequest('count_mismatch', `Клиент сообщил ${body.elementCount} элементов, на сервере ${uploadedRows}`);
  }

  if (body.geometryExpected !== undefined) {
    const expected = body.geometryExpected;
    const actual = d.prepare('SELECT COUNT(*) AS n FROM version_geometry WHERE version_id=?').get(version.version_id).n;
    if (!Number.isSafeInteger(expected) || expected < 0 || expected !== actual) {
      throw conflict('geometry_incomplete', 'Geometry count mismatch', { expected, actual });
    }
    const skips = body.metadata?.geometrySkips;
    if (skips !== undefined && body.metadata.geometryExported === true) {
      const counts = isPlainObject(skips) ? Object.values(skips) : [-1];
      if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)
          || counts.reduce((sum, n) => sum + n, expected) !== uploadedRows) {
        throw conflict('geometry_coverage', 'Each row must have geometry or a skip reason');
      }
    }
  }
  const fieldSet = new Set();
  if (Array.isArray(body?.fields)) {
    for (const field of body.fields) {
      if (typeof field === 'string' && field.trim() && !BASE_COLUMNS.has(field.trim())) fieldSet.add(field.trim());
    }
  }
  let inserted = 0;

  try {
    d.prepare('DELETE FROM version_elements WHERE version_id = ?').run(version.version_id);
    const insert = d.prepare(`INSERT INTO version_elements
      (version_id, guid, el_num, revit_id, name, type, category, data_json)
      VALUES (@version_id, @guid, @el_num, @revit_id, @name, @type, @category, @data_json)`);
    const insertChunk = d.transaction((normalized) => {
      for (const row of normalized) insert.run(row);
    });

    for (const chunk of chunks) {
      const file = chunkPath(version.version_id, chunk.chunk_index);
      if (!fs.existsSync(file)) throw new Error(`не найден staging-файл порции ${chunk.chunk_index}`);
      const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(rows) || rows.length !== chunk.rows) {
        throw new Error(`порция ${chunk.chunk_index} повреждена: ожидалось ${chunk.rows} строк`);
      }
      const normalized = [];
      for (const row of rows) {
        if (!isPlainObject(row)) throw new Error(`порция ${chunk.chunk_index}: строка не объект`);
        const guid = cleanText(row.Guid, 512);
        const elNum = toNumberLoose(row.ElNum);
        if (!guid || elNum === null) throw new Error(`порция ${chunk.chunk_index}: некорректные Guid/ElNum`);
        for (const key of Object.keys(row)) {
          if (!BASE_COLUMNS.has(key)) fieldSet.add(key);
        }
        normalized.push({
          version_id: version.version_id,
          guid,
          el_num: elNum,
          revit_id: cleanText(row.Id, 512) || null,
          name: row.Name === undefined || row.Name === null ? null : String(row.Name),
          type: row.Type === undefined || row.Type === null ? null : String(row.Type),
          category: row.Category === undefined || row.Category === null ? null : String(row.Category),
          data_json: JSON.stringify(row),
        });
      }
      insertChunk(normalized);
      inserted += normalized.length;
    }
  } catch (error) {
    d.prepare('DELETE FROM version_elements WHERE version_id = ?').run(version.version_id);
    d.prepare('DELETE FROM upload_chunks WHERE version_id = ?').run(version.version_id);
    d.prepare('DELETE FROM version_geometry WHERE version_id = ?').run(version.version_id);
    d.prepare(`UPDATE versions SET state = 'failed', error = ?, uploaded_chunks = 0, uploaded_rows = 0,
      geometry_elements = 0, updated_at = ? WHERE version_id = ?`).run(String(error.message || error).slice(0, 2000), nowIso(), version.version_id);
    removeExportDir(version.version_id);
    log.error('не удалось сохранить выгрузку', { exportId: version.version_id, error: error.message });
    if (error instanceof ApiError) throw error;
    throw new ApiError(422, 'import_failed', `Не удалось сохранить выгрузку: ${error.message}`);
  }

  const fields = [...fieldSet].sort((a, b) => a.localeCompare(b, 'ru'));
  const fieldsJson = JSON.stringify(fields);
  const completedAt = nowIso();
  const requestedDate = cleanText(body?.date ?? body?.version?.date, 64) || null;
  const completionMeta = isPlainObject(body?.metadata) ? body.metadata : null;
  const nextIndex = Number(d.prepare(`SELECT COALESCE(MAX(version_index), 0) AS n
    FROM versions WHERE model_id = ? AND state = 'completed'`).get(version.model_id).n) + 1;
  const geometryElements = d.prepare('SELECT COUNT(*) AS n FROM version_geometry WHERE version_id = ?')
    .get(version.version_id).n;
  d.transaction(() => {
    if (body.geometryExpected !== undefined && inserted && d.prepare(`SELECT 1 FROM version_geometry g
      LEFT JOIN version_elements e USING(version_id,guid) WHERE g.version_id=? AND e.guid IS NULL LIMIT 1`).get(version.version_id)) {
      throw conflict('geometry_orphan', 'Geometry has no matching element');
    }
    packVersion(d, version.version_id);
    d.prepare(`UPDATE versions SET
        state = 'completed', version_index = ?, date = COALESCE(?, date), completed_at = ?,
        elements = ?, fields = ?, fields_json = ?, geometry_elements = ?, metadata_json = ?, error = NULL, updated_at = ?
      WHERE version_id = ?`)
      .run(
        nextIndex, requestedDate, completedAt, inserted, fields.length, fieldsJson, geometryElements,
        completionMeta ? JSON.stringify({ ...parseJson(version.metadata_json, {}), completion: completionMeta }) : version.metadata_json,
        completedAt, version.version_id,
      );
    d.prepare('DELETE FROM upload_chunks WHERE version_id = ?').run(version.version_id);
    d.prepare('UPDATE models SET updated_at = ? WHERE model_id = ?').run(completedAt, version.model_id);
  })();
  removeExportDir(version.version_id);
  version = versionRow(version.version_id);
  log.info('выгрузка завершена', {
    exportId: version.version_id,
    modelId: version.model_id,
    versionIndex: nextIndex,
    elements: inserted,
    fields: fields.length,
    geometryElements,
  });
  return exportStatus(version);
}

/** Cancels an unfinished upload and removes its staging rows/files. */
export function abortExport(exportId) {
  const version = requireExport(exportId);
  if (version.state === 'completed') {
    throw conflict('export_completed', 'Завершённую версию нельзя отменить');
  }
  if (version.state === 'uploading') {
    const d = db();
    const now = nowIso();
    d.transaction(() => {
      d.prepare('DELETE FROM version_elements WHERE version_id = ?').run(version.version_id);
      d.prepare('DELETE FROM upload_chunks WHERE version_id = ?').run(version.version_id);
      d.prepare('DELETE FROM version_geometry WHERE version_id = ?').run(version.version_id);
      d.prepare(`UPDATE versions SET state = 'aborted', error = 'Выгрузка отменена клиентом',
        uploaded_chunks = 0, uploaded_rows = 0, geometry_elements = 0, updated_at = ? WHERE version_id = ?`)
        .run(now, version.version_id);
    })();
    removeExportDir(version.version_id);
    log.info('выгрузка отменена', { exportId: version.version_id });
  }
  return exportStatus(versionRow(version.version_id));
}

// ---------------------------------------------------------------------------
// Published catalog for BI and viewer
// ---------------------------------------------------------------------------
/** Completed models only; drafts and aborted/failed uploads are hidden. */
export function listModels() {
  return db().prepare(`SELECT m.* FROM models m
    WHERE EXISTS (SELECT 1 FROM versions v WHERE v.model_id = m.model_id AND v.state = 'completed')
    ORDER BY m.name COLLATE NOCASE, m.model_id`).all();
}

export function getModel(modelId) {
  const row = modelRow(modelId);
  if (!row) return null;
  const exists = db().prepare(`SELECT 1 AS x FROM versions
    WHERE model_id = ? AND state = 'completed' LIMIT 1`).get(String(modelId));
  return exists ? row : null;
}

export function listVersions(modelId) {
  return db().prepare(`SELECT * FROM versions
    WHERE model_id = ? AND state = 'completed'
    ORDER BY COALESCE(version_index, 0) DESC, completed_at DESC`).all(String(modelId));
}

export function getVersion(versionId) {
  const row = versionRow(versionId);
  return row && row.state === 'completed' ? row : null;
}

export function listAllModelsWithVersions() {
  return listModels().map((model) => ({
    ...model,
    versions: listVersions(model.model_id).map(publicVersion),
  }));
}

/** Version metadata safe to expose in the catalog. */
export function publicVersion(row) {
  return {
    id: row.version_id,
    versionIndex: row.version_index ?? null,
    date: row.date ?? null,
    totalElementsCount: row.elements ?? 0,
    status: 'completed',
    completedAt: row.completed_at ?? null,
    elements: row.elements ?? 0,
    fields: row.fields ?? 0,
    geometryElements: row.geometry_elements ?? 0,
  };
}

export function columns(versionId) {
  const version = getVersion(versionId);
  if (!version) throw notFound('version_not_found', `Версия не найдена: ${versionId}`);
  const fields = parseJson(version.fields_json, []);
  return Array.isArray(fields) ? fields : [];
}

export function lastCompletedAt() {
  return db().prepare("SELECT MAX(completed_at) AS at FROM versions WHERE state = 'completed'").get()?.at ?? null;
}

export function status() {
  const d = db();
  const one = (sql) => d.prepare(sql).get()?.n ?? 0;
  return {
    models: one("SELECT COUNT(DISTINCT model_id) AS n FROM versions WHERE state = 'completed'"),
    versions: one("SELECT COUNT(*) AS n FROM versions WHERE state = 'completed'"),
    elements: one("SELECT COALESCE(SUM(elements), 0) AS n FROM versions WHERE state = 'completed'"),
    geometryElements: one("SELECT COALESCE(SUM(geometry_elements), 0) AS n FROM versions WHERE state = 'completed'"),
    uploading: one("SELECT COUNT(*) AS n FROM versions WHERE state = 'uploading'"),
    updatedAt: lastCompletedAt(),
  };
}

/**
 * Returns stored rows in the Tangl getTable-like shape expected by BimContour BI:
 * base columns plus the requested BI fields. Reads SQLite only.
 */
export function fetchTable(versionId, fields = []) {
  const version = getVersion(versionId);
  if (!version) throw notFound('version_not_found', `Версия не найдена: ${versionId}`);
  const model = modelRow(version.model_id);
  const wanted = Array.isArray(fields) ? fields.filter((field) => typeof field === 'string') : [];
  const rows = [];
  const statement = db().prepare(`SELECT guid, el_num, revit_id, name, type, category, data_json
    FROM version_elements WHERE version_id = ? ORDER BY el_num, guid`);
  for (const item of statement.iterate(versionId)) {
    const data = parseJson(item.data_json, null);
    if (!data || typeof data !== 'object') continue;
    const row = {
      Id: item.revit_id ?? undefined,
      Guid: item.guid,
      ElementGuid: data.ElementGuid ?? item.guid,
      Name: item.name ?? undefined,
      Type: item.type ?? undefined,
      Category: item.category ?? undefined,
      ElNum: item.el_num,
      ModelId: version.model_id,
      ModelName: model?.name ?? version.model_id,
      ModelVersionId: versionId,
      IsRef: 0,
    };
    for (const field of wanted) {
      if (Object.hasOwn(data, field)) row[field] = data[field];
    }
    rows.push(row);
  }
  return { rows, isReady: true };
}

/**
 * One published element with all exported BI properties (for a viewer properties panel).
 * Lookup is by GUID or by the version-local ElNum; base columns are returned separately
 * from the Pars fields, Materials fields and Boundings fields.
 */
export function getElement(versionId, { guid, elNum } = {}) {
  const version = getVersion(versionId);
  if (!version) throw notFound('version_not_found', `Версия не найдена: ${versionId}`);
  const d = db();
  let row = null;
  if (guid !== undefined && guid !== null && String(guid).trim()) {
    row = d.prepare(`SELECT guid, el_num, revit_id, name, type, category, data_json
      FROM version_elements WHERE version_id = ? AND guid = ?`).get(versionId, String(guid).trim());
  } else if (elNum !== undefined && elNum !== null && String(elNum).trim() !== '') {
    const num = Number(elNum);
    if (!Number.isFinite(num)) throw badRequest('bad_request', 'elNum должен быть числом');
    row = d.prepare(`SELECT guid, el_num, revit_id, name, type, category, data_json
      FROM version_elements WHERE version_id = ? AND el_num = ? ORDER BY guid LIMIT 1`).get(versionId, num);
  } else {
    throw badRequest('bad_request', 'Укажите guid или elNum элемента');
  }
  if (!row) throw notFound('element_not_found', `Элемент не найден в версии ${versionId}`);
  const data = parseJson(row.data_json, {});
  const properties = {};
  for (const [key, value] of Object.entries(data && typeof data === 'object' ? data : {})) {
    if (BASE_COLUMNS.has(key) || value === null || value === undefined) continue;
    properties[key] = value;
  }
  return {
    versionId,
    modelId: version.model_id,
    guid: row.guid,
    elNum: row.el_num,
    revitId: row.revit_id ?? null,
    name: row.name ?? '',
    type: row.type ?? '',
    category: row.category ?? '',
    properties,
    propertiesCount: Object.keys(properties).length,
  };
}

/** Paged viewer geometry of a completed version, ordered by the BI element number. */
export function getGeometry(versionId, { offset: offsetRaw = 0, limit: limitRaw = 5000 } = {}) {
  const version = getVersion(versionId);
  if (!version) throw notFound('version_not_found', `Версия не найдена: ${versionId}`);
  const offset = Math.max(0, Number.isInteger(Number(offsetRaw)) ? Number(offsetRaw) : 0);
  const limit = Math.min(20000, Math.max(1, Number.isInteger(Number(limitRaw)) ? Number(limitRaw) : 5000));
  const d = db();
  const packed = legacyPage(d, version, offset, limit);
  if (packed) return packed;
  const total = d.prepare('SELECT COUNT(*) AS n FROM version_geometry WHERE version_id = ?').get(versionId).n;
  const rows = d.prepare(`SELECT g.guid, g.data_json, g.triangles, e.el_num, e.name, e.category
    FROM version_geometry g
    LEFT JOIN version_elements e ON e.version_id = g.version_id AND e.guid = g.guid
    WHERE g.version_id = ?
    ORDER BY COALESCE(e.el_num, 9223372036854775807), g.guid
    LIMIT ? OFFSET ?`).all(versionId, limit, offset);
  return {
    versionId,
    modelId: version.model_id,
    total,
    offset,
    limit,
    items: rows.map((row) => ({
      ...parseJson(row.data_json, { guid: row.guid }),
      elNum: row.el_num ?? null,
      name: row.name ?? null,
      category: row.category ?? null,
      triangles: row.triangles,
    })),
  };
}

export { parseJson, versionRow, modelRow };
