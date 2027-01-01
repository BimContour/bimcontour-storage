# BimContour Storage REST API

The default base URL is `http://127.0.0.1:8788`. Requests and responses use UTF-8 JSON.
Errors return HTTP status 4xx or 5xx and `{"error":{"code":"...","message":"...","details"?:...}}`.

Catalog requests are local and require no authentication. If `BIMCONTOUR_STORAGE_TOKEN` is set,
every `/api/exports` request requires `Authorization: Bearer <token>` or `X-Api-Key: <token>`.
A missing or invalid token returns `401 upload_unauthorized`. With no token configured, uploads
are available over the server's listen address, which defaults to loopback.

## Service

| Method | Path | Response |
|---|---|---|
| GET | `/api/health` | `{ok:true, name:"BimContour Storage", version, uptimeSec}` |
| GET | `/api/summary` | `{models, versions, elements, geometryElements, uploading, updatedAt}` with published data totals |

## Revit export protocol

Both `exportId` and `versionId` identify the version being created and use `bcv-<uuid>`.
Model IDs use `bc-<uuid>`.

### 1. Start an export

`POST /api/exports`

```json
{
  "schemaVersion": 1,
  "model": { "name": "Demo project", "externalId": "revit-project:example", "fileName": "Demo.rvt" },
  "document": { "title": "Demo.rvt", "path": "C:\\Models\\Demo.rvt", "revitVersion": "2024" },
  "client": { "name": "BimContour.Revit.BiExport", "version": "0.1.0" }
}
```

`model.name` is required. `model.externalId` (the Revit ProjectGuid) associates later exports
with the same model. If omitted, each export creates a new model.

A successful request returns `201` and:

```json
{
  "exportId": "bcv-example",
  "versionId": "bcv-example",
  "modelId": "bc-example",
  "modelName": "Demo project",
  "state": "uploading",
  "versionIndex": null,
  "chunks": 0,
  "rows": 0,
  "elements": 0,
  "fields": 0,
  "geometryElements": 0
}
```

The new version stays out of `/api/models` while its state is `uploading`.

### 2. Upload element rows

`PUT /api/exports/:exportId/chunks/:index`

Indexes start at 0. Chunks can arrive out of order. Completion requires every index from 0 to N−1.

```json
{
  "rows": [
    {
      "Id": "123456", "Guid": "a1b2-example", "ElementGuid": "a1b2-example", "ElNum": 1, "IsRef": 0,
      "Name": "Wall 200 mm", "Type": "Wall 200 mm", "Category": "Walls",
      "Pars.Объем": "3.456", "Pars.Площадь": "17.28", "Pars.Длина": "8640",
      "Pars['KS_Номер корпуса']": "Building A",
      "Pars.Тип.Pars['Описание по классификатору']": "External walls",
      "Boundings.Top": "3000", "Boundings.Bottom": "0",
      "Materials.0.Volume": "3.456"
    }
  ]
}
```

Each row requires a nonempty `Guid` unique within the chunk and version, and a numeric `ElNum`.
Other columns may use BI field keys, including localized Revit field names. Base fields (`Id`,
`Guid`, `ElementGuid`, `ElNum`, `IsRef`, `Name`, `Type`, `Category`, `ModelId`,
`ModelName`, `ModelVersionId`) are excluded from the configurable column catalog.

The default limit is 5,000 rows per request (`BIMCONTOUR_STORAGE_MAX_CHUNK_ROWS`) and a 32 MB body.
Retrying the same index before completion replaces that chunk. The response is
`{exportId, versionId, index, rows, totalRows, chunks, state}`.

### 3. Upload optional 3D geometry

`PUT /api/exports/:exportId/geometry`

Send one or more requests before completion. Items use `guid` for replacement and Revit X/Y/Z axes
in meters. Each item must supply `positions` with optional triangle `indices`, or `bounds`
with three numbers each for `min` and `max`. Coordinates form x/y/z triples and triangle
indices come in triples. A version without geometry still supports reports and tables.

```json
{
  "items": [
    { "guid": "a1b2-example", "positions": [0,0,0, 1,0,0, 0,1,0], "indices": [0,1,2] },
    { "guid": "c3d4-example", "bounds": { "min": [0,0,0], "max": [0.2,4.0,3.0] } }
  ]
}
```

The request limit is 2,000 items by default (`BIMCONTOUR_STORAGE_MAX_GEOMETRY_ITEMS`), a 32 MB body,
and 450,000 vertices per item. The response is `{exportId, versionId, received, geometryElements, state}`.
Returns `400 invalid_geometry` for malformed items and `400 geometry_batch_too_large` for too many items.

### 4. Publish the version

`POST /api/exports/:exportId/complete`

```json
{ "elementCount": 7881, "chunks": 32, "metadata": { "geometryExported": true } }
```

- A missing chunk index returns `409 upload_incomplete`.
- If supplied, `elementCount` and `chunks` must match the upload (`400 count_mismatch`).
- The upload needs at least one row chunk or geometry item (`400 empty_export`).

The response includes the next model `versionIndex`, state `completed`, `elements`, `fields`,
`geometryElements`, `completedAt`, `modelId`, and `modelName`. Retrying completion returns the
same result. An import error (`422 import_failed`) changes the state to `failed` and clears staging data.

### 5. Inspect or cancel an incomplete export

`GET /api/exports/:exportId` returns the session state. `DELETE /api/exports/:exportId` marks an
incomplete export `aborted`. A completed version returns `409 export_completed` on cancellation.
Only completed versions appear in the catalog.

## Published data

| Method | Path | Description |
|---|---|---|
| GET | `/api/models?search=&allVersions=1` | Catalog with `latest` and `updatedAt`. `versions` contains only the latest item unless `allVersions=1`. |
| GET | `/api/models/:modelId/versions` | Completed versions, newest first |
| GET | `/api/versions/:versionId` | Version metadata and `fieldsList` |
| GET | `/api/versions/:versionId/columns` | BI column selector catalog, `{versionId, items:[ "Pars.Example" ]}` |
| GET | `/api/columns?modelVersionId=...` | Alias for the column selector catalog |
| POST | `/api/versions/:versionId/table` | `{fields:[...]}` returns `{rows:[...], isReady:true}` with Storage-side filtering and projection |
| GET | `/api/versions/:versionId/elements?elNum=...` or `/api/versions/:versionId/elements/:guid` | Element details `{guid, elNum, revitId, name, type, category, properties, propertiesCount}` with exported `Pars.*`, `Materials.*`, and `Boundings.*` properties |
| GET | `/api/versions/:versionId/geometry?offset=0&limit=5000` | Page `{versionId, modelId, total, offset, limit, items:[{guid, elNum, name, category, triangles, positions?, indices?, bounds?}]}` |

A published version contains fields such as:

```json
{
  "id": "bcv-example",
  "versionIndex": 2,
  "date": "2026-12-21T10:00:00.000Z",
  "totalElementsCount": 7881,
  "status": "completed",
  "completedAt": "2026-12-21T10:00:00.000Z",
  "elements": 7881,
  "fields": 42,
  "geometryElements": 7881
}
```

The table endpoint returns rows in `getTable` shape, retaining base fields `Id`, `Guid`,
`ElementGuid`, `Name`, `Type`, `Category`, `ElNum`, `ModelId`, `ModelName`, `ModelVersionId`,
and `IsRef`, plus the requested fields found in `data_json`.

Catalog errors include `404 model_not_found`, `404 version_not_found`, `404 element_not_found`,
and `400 bad_request`.

## Geometry v2

The complete request accepts an optional non-negative integer `geometryExpected`.
Storage compares it with the distinct uploaded GUID count and rejects unmatched
geometry when the export includes rows. For exports with `metadata.geometryExported`
set to true and a `metadata.geometrySkips` map of reason counts, the sum of skipped
and uploaded shapes must equal the row count. HTTP 409 leaves publication pending.
Retry a missing batch or abort an export with invalid identifiers. Existing clients
can omit these additional fields.

* `GET /api/versions/:id/geometry/v2/manifest` returns a gzip-compressed JSON directory
  with format 2, versionId, metres, model bounds, total and ordered blocks. Each block
  declares the SHA-256 of its uncompressed bytes, byte count and ordered element records.
* `GET /api/versions/:id/geometry/v2/:index` returns the corresponding gzip block
  (zero-based). Both endpoints use application/gzip, without HTTP Content-Encoding.
  For each record read positions Float32 values and then indices UInt32 values, all
  little endian. The two counts refer to scalar values. Bounds-only items use zero
  scalars. Blocks target 2 MiB or 1,000 items. Large single meshes occupy their own block.
* A missing directory returns 404. Use the existing paged geometry endpoint for v1.
  It preserves original numeric values and element order even for packed versions.

New publications pack automatically. To pack old versions, stop Storage, back up
the SQLite database including any WAL, then run `node server/pack-geometry.mjs`
with the same BIMCONTOUR_STORAGE_DATA_DIR. The command commits one version at a
time and skips completed packs. Ensure there is free disk space for WAL and cache
construction. SQLite reuses freed pages internally. A separate offline VACUUM is
optional. Restore the backup before downgrading the server to pre-v2 code.
