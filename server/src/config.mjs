// Configuration of the standalone BimContour Storage service.
import path from 'node:path';
import fs from 'node:fs';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const DATA_DIR = process.env.BIMCONTOUR_STORAGE_DATA_DIR || path.join(ROOT, 'data');
export const DB_PATH = path.join(DATA_DIR, 'bimcontour-storage.sqlite');
export const LOG_PATH = path.join(DATA_DIR, 'storage.log');
export const UPLOADS_DIR = path.join(DATA_DIR, 'exports');

export const PORT = Number(process.env.BIMCONTOUR_STORAGE_PORT || process.env.PORT || 8788);
export const HOST = process.env.HOST || '127.0.0.1';
export const APP = { name: 'BimContour Storage', version: '0.1.0', port: PORT };

export const STORAGE = {
  // Необязательный общий токен выгрузки. Если задан — плагин передаёт его в
  // Authorization: Bearer или X-Api-Key. Чтение каталога остаётся локальным и открытым.
  uploadToken: process.env.BIMCONTOUR_STORAGE_TOKEN || '',
  maxChunkRows: Number(process.env.BIMCONTOUR_STORAGE_MAX_CHUNK_ROWS || 5000),
  maxGeometryItems: Number(process.env.BIMCONTOUR_STORAGE_MAX_GEOMETRY_ITEMS || 2000),
  maxExportRows: 5_000_000,
  chunkBodyLimit: 32 * 1024 * 1024,
  geometryBodyLimit: 32 * 1024 * 1024,
};

export function ensureDirs() {
  for (const dir of [DATA_DIR, UPLOADS_DIR]) fs.mkdirSync(dir, { recursive: true });
}
