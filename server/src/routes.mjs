// HTTP contract of BimContour Storage (docs/API.md).
import { getDb } from './db.mjs';
import { readAsset } from './geometry.mjs';
import { APP, STORAGE } from './config.mjs';
import * as store from './store.mjs';
import { ApiError, badRequest, notFound } from './errors.mjs';
import { createLogger } from './log.mjs';

const log = createLogger('api');

function mapModel(model, versions, allVersions) {
  const items = versions.map(store.publicVersion);
  const latest = items[0] || null;
  return {
    id: model.model_id,
    name: model.name,
    externalModelId: model.external_id ?? null,
    versionsCount: items.length,
    versions: allVersions ? items : (latest ? [latest] : []),
    latest,
  };
}

export async function registerRoutes(app, startedAt = Date.now()) {
  app.get('/api/health', async () => ({
    ok: true,
    name: APP.name,
    version: APP.version,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
  }));

  app.get('/api/summary', async () => ({ ...store.status(), name: APP.name, version: APP.version }));

  // ---- upload session (Revit exporter) ------------------------------------
  app.post('/api/exports', async (req, reply) => {
    store.requireUploadAuth(req);
    reply.code(201);
    return store.createExport(req.body || {});
  });

  app.get('/api/exports/:exportId', async (req) => {
    store.requireUploadAuth(req);
    return store.getExport(req.params.exportId);
  });

  app.put('/api/exports/:exportId/chunks/:index', {
    bodyLimit: STORAGE.chunkBodyLimit,
  }, async (req) => {
    store.requireUploadAuth(req);
    return store.putChunk(req.params.exportId, req.params.index, req.body || {});
  });

  app.put('/api/exports/:exportId/geometry', {
    bodyLimit: STORAGE.geometryBodyLimit,
  }, async (req) => {
    store.requireUploadAuth(req);
    return store.putGeometry(req.params.exportId, req.body || {});
  });

  app.post('/api/exports/:exportId/complete', async (req) => {
    store.requireUploadAuth(req);
    return store.completeExport(req.params.exportId, req.body || {});
  });

  app.delete('/api/exports/:exportId', async (req) => {
    store.requireUploadAuth(req);
    return store.abortExport(req.params.exportId);
  });

  // ---- published catalog (BI, viewer) -------------------------------------
  app.get('/api/models', async (req) => {
    const search = String(req.query?.search || '').trim().toLowerCase();
    const allVersions = ['1', 'true', 'yes'].includes(String(req.query?.allVersions || '').toLowerCase());
    const models = store.listModels().map((model) => mapModel(
      model,
      store.listVersions(model.model_id),
      allVersions,
    ));
    const filtered = search ? models.filter((model) => String(model.name || '').toLowerCase().includes(search)) : models;
    return {
      updatedAt: store.lastCompletedAt(),
      source: 'bimcontour',
      total: filtered.length,
      items: filtered,
    };
  });

  app.get('/api/models/:modelId/versions', async (req) => {
    const model = store.getModel(req.params.modelId);
    if (!model) throw notFound('model_not_found', `Модель не найдена: ${req.params.modelId}`);
    return {
      modelId: model.model_id,
      modelName: model.name,
      items: store.listVersions(model.model_id).map(store.publicVersion),
    };
  });

  app.get('/api/versions/:versionId', async (req) => {
    const version = store.getVersion(req.params.versionId);
    if (!version) throw notFound('version_not_found', `Версия не найдена: ${req.params.versionId}`);
    const model = store.modelRow(version.model_id);
    return {
      ...store.publicVersion(version),
      versionId: version.version_id,
      modelId: version.model_id,
      modelName: model?.name ?? null,
      fieldsList: store.columns(version.version_id),
    };
  });

  app.get('/api/versions/:versionId/columns', async (req) => {
    const version = store.getVersion(req.params.versionId);
    if (!version) throw notFound('version_not_found', `Версия не найдена: ${req.params.versionId}`);
    return { versionId: version.version_id, items: store.columns(version.version_id) };
  });

  // Alias in the style of the BI constructor endpoint.
  app.get('/api/columns', async (req) => {
    const versionId = String(req.query?.modelVersionId || req.query?.versionId || '').trim();
    if (!versionId) throw badRequest('bad_request', 'modelVersionId обязателен');
    const version = store.getVersion(versionId);
    if (!version) throw notFound('version_not_found', `Версия не найдена: ${versionId}`);
    return { modelVersionId: versionId, items: store.columns(versionId) };
  });

  app.post('/api/versions/:versionId/table', async (req) => {
    const fields = Array.isArray(req.body) ? req.body : (Array.isArray(req.body?.fields) ? req.body.fields : []);
    return store.fetchTable(req.params.versionId, fields);
  });

  app.get('/api/versions/:versionId/elements', async (req) => {
    const elNum = req.query?.elNum;
    const guid = req.query?.guid;
    if ((elNum === undefined || elNum === '') && (guid === undefined || guid === '')) {
      throw badRequest('bad_request', 'Укажите elNum или guid элемента');
    }
    return store.getElement(req.params.versionId, { guid, elNum });
  });

  app.get('/api/versions/:versionId/elements/:guid', async (req) => store.getElement(req.params.versionId, {
    guid: req.params.guid,
  }));

  app.get('/api/versions/:versionId/geometry/v2/:part', async (req, reply) => {
    const { versionId, part } = req.params;
    if (!store.getVersion(versionId)) throw notFound('version_not_found', 'Unknown version');
    if (part !== 'manifest' && !/^[0-9]{1,9}$/.test(part)) throw badRequest('bad_part', 'Invalid geometry block');
    const payload = readAsset(getDb(), versionId, part === 'manifest' ? undefined : Number(part));
    return reply.type('application/gzip').send(payload);
  });

  app.get('/api/versions/:versionId/geometry', async (req) => store.getGeometry(req.params.versionId, {
    offset: req.query?.offset,
    limit: req.query?.limit,
  }));
}

export function logRequestSummary(req, reply) {
  const ms = reply.elapsedTime;
  if (reply.statusCode >= 500 || ms > 5000) {
    log.warn(`${req.method} ${req.url} → ${reply.statusCode}`, { ms: Math.round(ms) });
  }
}

export { ApiError };
