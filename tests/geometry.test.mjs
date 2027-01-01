import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { gunzipSync } from 'node:zlib';
import { geometrySchema, packVersion, readAsset, legacyPage } from '../server/src/geometry.mjs';

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(geometrySchema);
  db.exec(`CREATE TABLE version_geometry(version_id, guid, triangles, data_json);
    CREATE TABLE version_elements(version_id, guid, el_num, name, category);`);
  return db;
}

test('migration is idempotent and shares exact shapes across versions without downcasting v1', t => {
  const db = fixture(t);
  const positions = [Math.PI,0,0, 0,1,0, 0,0,1];
  for (const id of ['v1','v2']) {
    db.prepare('INSERT INTO version_geometry VALUES (?,?,?,?)').run(id, id, 1, JSON.stringify({ guid:id, positions }));
    db.prepare('INSERT INTO version_elements VALUES (?,?,?,?,?)').run(id, id, 8, 'wall', 'category');
    const version = { version_id: id, geometry_elements: 1 };
    assert.equal(legacyPage(db, version, 0, 10), null);
    db.transaction(packVersion)(db, id);
    db.transaction(packVersion)(db, id);
    const page = legacyPage(db, version, 0, 10);
    assert.deepEqual(page.items[0].positions, positions);
    assert.equal(page.items[0].guid, id);
    assert.equal(legacyPage(db, version, 1, 1).items.length, 0);
    const manifest = JSON.parse(gunzipSync(readAsset(db,id)));
    assert.equal(manifest.blocks[0].items[0].elNum, 8);
    assert.equal(gunzipSync(readAsset(db,id,0)).readFloatLE(), Math.fround(Math.PI));
    assert.throws(() => readAsset(db,id,1), { status: 404 });
  }
  for (const [table,n] of Object.entries({shape_bodies:1,shape_refs:2,geometry_blocks:1,version_geometry:0})) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n,n);
  }
});

test('invalid input rolls back staging and all derived records', t => {
  const db = fixture(t);
  const add = db.prepare('INSERT INTO version_geometry VALUES (?,?,?,?)');
  add.run('v','1',12,'{"guid":"1","bounds":{"min":[0,0,0],"max":[1,1,1]}}');
  add.run('v','2',1,'bad');
  assert.throws(() => db.transaction(packVersion)(db,'v'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM version_geometry').get().n,2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shape_refs').get().n,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shape_bodies').get().n,0);
});
