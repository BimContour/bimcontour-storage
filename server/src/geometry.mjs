import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { notFound, conflict } from './errors.mjs';

// The lossless source and the GPU cache deliberately have independent identities.
export const geometrySchema = `
CREATE TABLE IF NOT EXISTS shape_bodies (
  digest TEXT PRIMARY KEY, source BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS shape_refs (
  version_id TEXT NOT NULL, guid TEXT NOT NULL, digest TEXT NOT NULL,
  triangles INTEGER NOT NULL, ordinal INTEGER NOT NULL,
  PRIMARY KEY(version_id,guid), UNIQUE(version_id,ordinal)
);
CREATE TABLE IF NOT EXISTS geometry_blocks (
  digest TEXT PRIMARY KEY, payload BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS geometry_directory (
  version_id TEXT NOT NULL, block_no INTEGER NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(version_id,block_no)
);
CREATE TABLE IF NOT EXISTS geometry_manifests (
  version_id TEXT PRIMARY KEY, payload BLOB NOT NULL
);`;

const digest = data => createHash('sha256').update(data).digest('hex');
const compress = data => gzipSync(data, { level: 1 });
const limit = 2 * 1024 * 1024;

function extend(box, xyz) {
  for (let i = 0; i < xyz.length; i++) {
    const k = i % 3;
    if (xyz[i] < box.min[k]) box.min[k] = xyz[i];
    if (xyz[i] > box.max[k]) box.max[k] = xyz[i];
  }
}

function words(values, integer = false) {
  const b = Buffer.allocUnsafe(values.length * 4);
  for (let i = 0; i < values.length; i++) {
    if (integer) b.writeUInt32LE(values[i], i * 4);
    else b.writeFloatLE(values[i], i * 4);
  }
  return b;
}

// Called inside the same transaction as publication, or by the offline migration.
// Iterate a narrow ordered index first. Sorting the JSON column spills large models to disk.
export function packVersion(db, id) {
  if (db.prepare('SELECT 1 FROM geometry_manifests WHERE version_id=?').get(id)) return;
  const rows = db.prepare(`SELECT g.guid,g.triangles,e.el_num,e.name,e.category FROM version_geometry g
    LEFT JOIN version_elements e USING(version_id,guid) WHERE g.version_id=?
    ORDER BY COALESCE(e.el_num,9223372036854775807),g.guid`).all(id);
  const load = db.prepare('SELECT data_json FROM version_geometry WHERE version_id=? AND guid=?');
  const body = db.prepare('INSERT OR IGNORE INTO shape_bodies VALUES (?,?)');
  const link = db.prepare('INSERT INTO shape_refs VALUES (?,?,?,?,?)');
  const block = db.prepare('INSERT OR IGNORE INTO geometry_blocks VALUES (?,?)');
  const entry = db.prepare('INSERT INTO geometry_directory VALUES (?,?,?)');
  const blocks = [];
  const bounds = { min: [Infinity,Infinity,Infinity], max: [-Infinity,-Infinity,-Infinity] };
  let parts = [], items = [], bytes = 0;
  function flush() {
    if (!items.length) return;
    const raw = Buffer.concat(parts);
    const hash = digest(raw);
    block.run(hash, compress(raw));
    entry.run(id, blocks.length, hash);
    blocks.push({ hash, bytes, items });
    parts = [];
    items = [];
    bytes = 0;
  }
  for (const [ordinal, row] of rows.entries()) {
    const { guid, ...shape } = JSON.parse(load.get(id, row.guid).data_json);
    const source = JSON.stringify(shape);
    const hash = digest(source);
    if (guid !== row.guid) throw conflict('geometry_identity', 'Geometry GUID mismatch');
    body.run(hash, compress(source));
    link.run(id, guid, hash, row.triangles, ordinal);
    const { positions = [], indices = [] } = shape;
    const length = (positions.length + indices.length) * 4;
    if (items.length && (bytes + length > limit || items.length >= 1000)) flush();
    if (shape.bounds) {
      extend(bounds, shape.bounds.min);
      extend(bounds, shape.bounds.max);
    }
    extend(bounds, positions);
    parts.push(words(positions), words(indices, true));
    items.push({ guid, elNum: row.el_num, name: row.name, category: row.category,
      triangles: row.triangles, bounds: shape.bounds, positions: positions.length, indices: indices.length });
    bytes += length;
  }
  flush();
  const manifest = { format: 2, versionId: id, units: 'm', total: rows.length, bounds: rows.length ? bounds : null, blocks };
  db.prepare('INSERT INTO geometry_manifests VALUES (?,?)').run(id, compress(JSON.stringify(manifest)));
  db.prepare('DELETE FROM version_geometry WHERE version_id=?').run(id);
}

export function readAsset(db, id, index) {
  const record = index === undefined
    ? db.prepare('SELECT payload FROM geometry_manifests WHERE version_id=?').get(id)
    : db.prepare(`SELECT b.payload FROM geometry_directory d JOIN geometry_blocks b USING(digest)
        WHERE d.version_id=? AND d.block_no=?`).get(id, index);
  if (!record) throw notFound('geometry_unavailable', 'Geometry v2 unavailable');
  return record.payload;
}

export function legacyPage(db, version, offset, limit) {
  const id = version.version_id;
  if (!db.prepare('SELECT 1 FROM geometry_manifests WHERE version_id=?').get(id)) return null;
  const rows = db.prepare(`SELECT r.guid,r.triangles,b.source,e.el_num,e.name,e.category
    FROM shape_refs r JOIN shape_bodies b USING(digest)
    LEFT JOIN version_elements e ON e.version_id=r.version_id AND e.guid=r.guid
    WHERE r.version_id=? AND r.ordinal>=? ORDER BY r.ordinal LIMIT ?`).all(id, offset, limit);
  return { versionId: id, modelId: version.model_id, total: version.geometry_elements, offset, limit,
    items: rows.map(r => ({ guid: r.guid, ...JSON.parse(gunzipSync(r.source)), elNum: r.el_num,
      name: r.name, category: r.category, triangles: r.triangles })) };
}
