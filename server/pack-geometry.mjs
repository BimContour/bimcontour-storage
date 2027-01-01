import { openDb, closeDb } from './src/db.mjs';
import { packVersion } from './src/geometry.mjs';

const db = openDb();
try {
  const versions = db.prepare(`SELECT version_id,geometry_elements FROM versions
    WHERE state='completed' AND version_id NOT IN (SELECT version_id FROM geometry_manifests)`).all();
  const migrate = db.transaction(({ version_id: id, geometry_elements: expected }) => {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM version_geometry WHERE version_id=?').get(id);
    if (n !== expected) throw Error('Incomplete legacy geometry. Restore the backup before retrying.');
    packVersion(db, id);
  });
  for (const version of versions) migrate.immediate(version);
  console.log('Packed versions:', versions.length);
} finally {
  closeDb();
}
