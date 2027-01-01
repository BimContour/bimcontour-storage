// SQLite schema and connection for BimContour Storage.
import { geometrySchema } from './geometry.mjs';
import Database from 'better-sqlite3';
import { DB_PATH, ensureDirs } from './config.mjs';
import { createLogger } from './log.mjs';

const log = createLogger('db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS models (
  model_id    TEXT PRIMARY KEY,
  external_id TEXT,
  name        TEXT NOT NULL,
  data_json   TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_models_name ON models(name);
CREATE INDEX IF NOT EXISTS idx_models_external ON models(external_id);

-- Версия создаётся в состоянии uploading и становится видимой в каталоге только
-- после complete. Строки и геометрия незавершённой выгрузки в каталог не попадают.
CREATE TABLE IF NOT EXISTS versions (
  version_id       TEXT PRIMARY KEY,
  model_id         TEXT NOT NULL,
  version_index    INTEGER,
  state            TEXT NOT NULL DEFAULT 'uploading',
  date             TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  completed_at     TEXT,
  elements         INTEGER NOT NULL DEFAULT 0,
  fields           INTEGER NOT NULL DEFAULT 0,
  fields_json      TEXT,
  uploaded_chunks  INTEGER NOT NULL DEFAULT 0,
  uploaded_rows    INTEGER NOT NULL DEFAULT 0,
  geometry_elements INTEGER NOT NULL DEFAULT 0,
  metadata_json    TEXT,
  error            TEXT
);
CREATE INDEX IF NOT EXISTS idx_versions_model ON versions(model_id, state);

CREATE TABLE IF NOT EXISTS upload_chunks (
  version_id   TEXT NOT NULL,
  chunk_index  INTEGER NOT NULL,
  rows         INTEGER NOT NULL,
  bytes        INTEGER NOT NULL DEFAULT 0,
  received_at  TEXT NOT NULL,
  PRIMARY KEY(version_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS version_elements (
  version_id TEXT NOT NULL,
  guid       TEXT NOT NULL,
  el_num     INTEGER,
  revit_id   TEXT,
  name       TEXT,
  type       TEXT,
  category   TEXT,
  data_json  TEXT NOT NULL,
  PRIMARY KEY(version_id, guid)
);
CREATE INDEX IF NOT EXISTS idx_elements_version ON version_elements(version_id, el_num);

-- Геометрия для viewer: меш (positions/indices) или габаритный параллелепипед
-- (bounds.min/max). Единицы — метры, оси Revit X/Y/Z.
CREATE TABLE IF NOT EXISTS version_geometry (
  version_id  TEXT NOT NULL,
  guid        TEXT NOT NULL,
  data_json   TEXT NOT NULL,
  triangles   INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  PRIMARY KEY(version_id, guid)
);
`;

let db = null;

export function openDb() {
  if (db) return db;
  ensureDirs();
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(SCHEMA);
  db.exec(geometrySchema);
  log.info('SQLite открыта', { path: DB_PATH });
  return db;
}

export function getDb() {
  return db || openDb();
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

export { DB_PATH };
