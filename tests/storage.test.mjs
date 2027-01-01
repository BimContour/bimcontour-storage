import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'test-storage-token';

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, child) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Сервер завершился с кодом ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch { /* server still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('BimContour Storage не ответил на /api/health');
}

test('standalone storage: authorized upload, rows, geometry, versions and errors', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimcontour-storage-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let stderr = '';
  const child = spawn(process.execPath, ['server/src/index.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      BIMCONTOUR_STORAGE_DATA_DIR: tempDir,
      BIMCONTOUR_STORAGE_TOKEN: TOKEN,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  await waitForHealth(base, child);

  const call = async (pathname, { method = 'GET', body, auth = false, token = TOKEN } = {}) => {
    const response = await fetch(`${base}/api${pathname}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(auth ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
  };

  const health = await call('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.name, 'BimContour Storage');
  assert.equal(health.body.ok, true);
  assert.equal(health.headers.get('access-control-allow-origin'), '*');

  let summary = await call('/summary');
  assert.equal(summary.body.models, 0);
  assert.equal(summary.body.versions, 0);

  // Upload authorization is enforced when the token is configured.
  const unauthorized = await call('/exports', {
    method: 'POST',
    body: { model: { name: 'Без токена' } },
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.body.error.code, 'upload_unauthorized');
  const wrongToken = await call('/exports', {
    method: 'POST', auth: true, token: 'wrong',
    body: { model: { name: 'Неверный токен' } },
  });
  assert.equal(wrongToken.status, 401);

  const created = await call('/exports', {
    method: 'POST',
    auth: true,
    body: {
      model: { name: 'Демо-проект BimContour', externalId: 'project-demo-0001', fileName: 'Demo.rvt' },
      document: { title: 'Demo.rvt', revitVersion: '2024' },
      client: { name: 'BimContour.Revit.BiExport', version: '1.0.0' },
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.state, 'uploading');
  const { exportId, modelId, versionId } = created.body;
  assert.match(exportId, /^bcv-/);
  assert.match(modelId, /^bc-/);

  // Drafts are invisible until complete.
  let models = await call('/models');
  assert.equal(models.body.total, 0);
  summary = await call('/summary');
  assert.equal(summary.body.uploading, 1);

  const rows = [
    {
      Id: '1001', Guid: '11111111-1111-4111-8111-111111111101', ElementGuid: '11111111-1111-4111-8111-111111111101',
      ElNum: 1, IsRef: 0, Name: 'Демо-плита 1', Type: 'Демо-плита 1', Category: 'Перекрытия',
      'Pars.Объем': '12.5', 'Pars.Площадь': '30', "Pars['KS_Номер корпуса']": 'Корпус A',
      "Pars.Тип.Pars['Описание по классификатору']": 'DEMO_Фундаментная плита',
    },
    {
      Id: '1002', Guid: '11111111-1111-4111-8111-111111111102', ElementGuid: '11111111-1111-4111-8111-111111111102',
      ElNum: 2, IsRef: 0, Name: 'Демо-колонна 1', Type: 'Демо-колонна 1', Category: 'Колонны',
      'Pars.Объем': '4.25', 'Pars.Площадь': '8', "Pars['KS_Номер корпуса']": 'Корпус A',
    },
  ];

  const chunk = await call(`/exports/${exportId}/chunks/0`, {
    method: 'PUT', auth: true, body: { rows },
  });
  assert.equal(chunk.status, 200);
  assert.equal(chunk.body.rows, 2);
  assert.equal(chunk.body.totalRows, 2);

  // Idempotent retry of the same chunk replaces it.
  const retry = await call(`/exports/${exportId}/chunks/0`, {
    method: 'PUT', auth: true, body: { rows },
  });
  assert.equal(retry.body.totalRows, 2);
  assert.equal(retry.body.chunks, 1);

  // Geometry: one mesh and one bounds-only fallback element.
  const geometry = await call(`/exports/${exportId}/geometry`, {
    method: 'PUT',
    auth: true,
    body: {
      items: [
        {
          guid: rows[0].Guid,
          positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1],
          indices: [0, 1, 2, 0, 2, 1, 3, 4, 5, 3, 5, 4],
        },
        { guid: rows[1].Guid, bounds: { min: [0, 0, 0], max: [0.4, 0.4, 3] } },
      ],
    },
  });
  assert.equal(geometry.status, 200);
  assert.equal(geometry.body.geometryElements, 2);
  assert.equal(geometry.body.received, 2);

  const invalidGeometry = await call(`/exports/${exportId}/geometry`, {
    method: 'PUT', auth: true, body: { items: [{ guid: rows[0].Guid, positions: [0, 1] }] },
  });
  assert.equal(invalidGeometry.status, 400);
  assert.equal(invalidGeometry.body.error.code, 'invalid_geometry');

  const missingGeometry = await call(`/exports/${exportId}/complete`, {
    method: 'POST', auth: true, body: { elementCount: 2, chunks: 1, geometryExpected: 3 },
  });
  assert.equal(missingGeometry.status, 409);
  assert.equal(missingGeometry.body.error.code, 'geometry_incomplete');

  const incompleteCoverage = await call(`/exports/${exportId}/complete`, {
    method: 'POST', auth: true, body: { geometryExpected: 2,
      metadata: { geometryExported: true, geometrySkips: { noMesh: 1 } } },
  });
  assert.equal(incompleteCoverage.body.error.code, 'geometry_coverage');

  const wrongCount = await call(`/exports/${exportId}/complete`, {
    method: 'POST', auth: true, body: { elementCount: 99 },
  });
  assert.equal(wrongCount.status, 400);
  assert.equal(wrongCount.body.error.code, 'count_mismatch');

  const completed = await call(`/exports/${exportId}/complete`, {
    method: 'POST', auth: true, body: { elementCount: 2, chunks: 1, geometryExpected: 2 },
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.state, 'completed');
  assert.equal(completed.body.versionIndex, 1);
  assert.equal(completed.body.elements, 2);
  assert.equal(completed.body.geometryElements, 2);
  assert.ok(completed.body.fields >= 4);

  // Published catalog and version metadata.
  models = await call('/models?allVersions=1');
  assert.equal(models.body.total, 1);
  assert.equal(models.body.items[0].id, modelId);
  assert.equal(models.body.items[0].latest.id, versionId);
  assert.equal(models.body.items[0].latest.geometryElements, 2);
  models = await call('/models?search=нет-такой');
  assert.equal(models.body.total, 0);

  const versions = await call(`/models/${encodeURIComponent(modelId)}/versions`);
  assert.equal(versions.body.items.length, 1);

  const version = await call(`/versions/${versionId}`);
  assert.equal(version.body.elements, 2);
  assert.ok(version.body.fieldsList.includes("Pars['KS_Номер корпуса']"));

  const columns = await call(`/versions/${versionId}/columns`);
  assert.ok(columns.body.items.includes('Pars.Объем'));
  assert.ok(!columns.body.items.includes('Guid'));
  const columnsAlias = await call(`/columns?modelVersionId=${versionId}`);
  assert.deepEqual(columnsAlias.body.items, columns.body.items);

  // Rows are returned in getTable-like shape with only requested fields.
  const table = await call(`/versions/${versionId}/table`, {
    method: 'POST', body: { fields: ['Pars.Объем', "Pars['KS_Номер корпуса']", 'Pars.Нет'] },
  });
  assert.equal(table.status, 200);
  assert.equal(table.body.isReady, true);
  assert.equal(table.body.rows.length, 2);
  assert.equal(table.body.rows[0].Guid, rows[0].Guid);
  assert.equal(table.body.rows[0].ElNum, 1);
  assert.equal(table.body.rows[0]['Pars.Объем'], '12.5');
  assert.equal(table.body.rows[0]["Pars['KS_Номер корпуса']"], 'Корпус A');
  assert.equal(Object.hasOwn(table.body.rows[0], 'Pars.Нет'), false);
  assert.equal(table.body.rows[0].ModelVersionId, versionId);

  // A viewer asks for one element's readable properties by ElNum or GUID.
  const elementByNum = await call(`/versions/${versionId}/elements?elNum=1`);
  assert.equal(elementByNum.status, 200);
  assert.equal(elementByNum.body.guid, rows[0].Guid);
  assert.equal(elementByNum.body.name, 'Демо-плита 1');
  assert.equal(elementByNum.body.category, 'Перекрытия');
  assert.equal(elementByNum.body.revitId, '1001');
  assert.equal(elementByNum.body.properties['Pars.Объем'], '12.5');
  assert.equal(elementByNum.body.properties['Guid'], undefined);
  const elementByGuid = await call(`/versions/${versionId}/elements/${encodeURIComponent(rows[1].Guid)}`);
  assert.equal(elementByGuid.status, 200);
  assert.equal(elementByGuid.body.elNum, 2);
  assert.equal(elementByGuid.body.properties['Pars.Площадь'], '8');
  const missingElement = await call(`/versions/${versionId}/elements?elNum=99999`);
  assert.equal(missingElement.status, 404);
  assert.equal(missingElement.body.error.code, 'element_not_found');

  // Viewer geometry is paged, mesh and bounds are both preserved.
  const geometryPage = await call(`/versions/${versionId}/geometry?offset=1&limit=1`);
  assert.equal(geometryPage.status, 200);
  assert.equal(geometryPage.body.total, 2);
  assert.equal(geometryPage.body.items.length, 1);
  assert.equal(geometryPage.body.items[0].guid, rows[1].Guid);
  assert.deepEqual(geometryPage.body.items[0].bounds, { min: [0, 0, 0], max: [0.4, 0.4, 3] });
  const geometryAll = await call(`/versions/${versionId}/geometry`);
  assert.equal(geometryAll.body.items.length, 2);
  const mesh = geometryAll.body.items.find((item) => item.guid === rows[0].Guid);
  assert.equal(mesh.positions.length, 18);
  assert.equal(mesh.indices.length, 12);
  assert.equal(mesh.triangles, 4);

  // Aborted upload with a gap is not published.
  const gap = await call('/exports', {
    method: 'POST', auth: true, body: { model: { name: 'Черновик', externalId: 'project-gap' } },
  });
  await call(`/exports/${gap.body.exportId}/chunks/1`, {
    method: 'PUT', auth: true, body: { rows: [rows[0]] },
  });
  const gapComplete = await call(`/exports/${gap.body.exportId}/complete`, {
    method: 'POST', auth: true, body: {},
  });
  assert.equal(gapComplete.status, 409);
  assert.equal(gapComplete.body.error.code, 'upload_incomplete');
  const aborted = await call(`/exports/${gap.body.exportId}`, { method: 'DELETE', auth: true });
  assert.equal(aborted.status, 200);
  assert.equal(aborted.body.state, 'aborted');
  assert.equal(fs.existsSync(path.join(tempDir, 'exports', gap.body.exportId)), false);

  // Second export of the same project = version 2 of the same model.
  const second = await call('/exports', {
    method: 'POST', auth: true, body: { model: { name: 'Демо-проект BimContour', externalId: 'project-demo-0001' } },
  });
  assert.equal(second.body.modelId, modelId);
  assert.notEqual(second.body.versionId, versionId);
  await call(`/exports/${second.body.exportId}/chunks/0`, {
    method: 'PUT', auth: true, body: { rows: [rows[0]] },
  });
  const secondDone = await call(`/exports/${second.body.exportId}/complete`, {
    method: 'POST', auth: true, body: {},
  });
  assert.equal(secondDone.body.versionIndex, 2);

  models = await call('/models?allVersions=1');
  assert.equal(models.body.total, 1);
  assert.deepEqual(models.body.items[0].versions.map((item) => item.versionIndex), [2, 1]);
  const oldVersion = await call(`/versions/${versionId}`);
  assert.equal(oldVersion.status, 200);
  assert.equal(oldVersion.body.elements, 2);

  const current = await call('/exports', {
    method: 'POST', auth: true, body: { model: { name: 'Shape identity' } },
  });
  const origin = '/exports/' + current.body.exportId;
  await call(origin + '/chunks/0', { method: 'PUT', auth: true, body: { rows: [rows[0]] } });
  const orphan = { guid: 'missing-row', bounds: { min: [0,0,0], max: [1,1,1] } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const upload = await call(origin + '/geometry', { method: 'PUT', auth: true, body: { items: [orphan] } });
    assert.equal(upload.body.geometryElements, 1);
  }
  const invalid = await call(origin + '/complete', {
    method: 'POST', auth: true, body: { geometryExpected: 1 },
  });
  assert.equal(invalid.body.error.code, 'geometry_orphan');
  const unpublished = await call('/versions/' + current.body.exportId + '/geometry/v2/manifest');
  assert.equal(unpublished.status, 404);
  await call(origin, { method: 'DELETE', auth: true });

  const unknown = await call('/versions/bcv-missing');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'version_not_found');

  assert.ok(!/uncaughtException|FAILED TO START/i.test(stderr), stderr.slice(0, 1200));
});
