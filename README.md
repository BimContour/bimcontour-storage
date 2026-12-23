# BimContour Storage

An open-source local BIM data store and REST API for Autodesk Revit exports. It accepts data from
[BimContour Exporter](https://github.com/BimContour/bimcontour-exporter) and serves
[BimContour BI](https://github.com/BimContour/bimcontour-bi) and
[BimContour Viewer](https://github.com/BimContour/bimcontour-viewer). It runs independently of Tangl Cloud.

## Quick start

Use Node.js 22 or newer. `better-sqlite3` provides prebuilt binaries for common platforms.

```powershell
npm install
npm start            # http://127.0.0.1:8788
npm test             # API and storage tests with a temporary database
curl http://127.0.0.1:8788/api/health
curl http://127.0.0.1:8788/api/summary
```

## How it works

1. **Export.** The Revit add-in opens an export with `POST /api/exports`, uploads rows with
   `PUT /api/exports/:id/chunks/:index` and optional geometry with `PUT /api/exports/:id/geometry`,
   then publishes with `POST /api/exports/:id/complete`. The catalog only shows published versions.
2. **Versions.** The Revit ProjectGuid is the model's `externalId`. A later export adds another
   immutable version of that model. The catalog provides version numbers and counts of elements,
   fields, and geometry.
3. **Reporting.** BI reads `/api/models`, `/api/versions/:id/columns`, and
   `POST /api/versions/:id/table`, materializes a snapshot in its own SQLite database, and calculates reports.
4. **3D.** The Viewer pages through `GET /api/versions/:id/geometry`. Responses contain meshes
   (`positions` and `indices`) or bounding boxes (`bounds`) in meters and include `guid`,
   `elNum`, `name`, and `category` for selection across BI tables and the viewer.

Storage retains the original parameter keys. Examples include `Pars.Объем`,
`Pars['KS_Номер корпуса']`, `Pars.Тип.Pars['Описание по классификатору']`, `Boundings.Top`,
and `Materials.0.Volume`. Storage validates the row shape and returns the fields requested by the client.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `BIMCONTOUR_STORAGE_PORT` / `PORT` | `8788` | HTTP port |
| `HOST` | `127.0.0.1` | Listen address |
| `BIMCONTOUR_STORAGE_DATA_DIR` | `./data` | SQLite database, logs, and staged uploads |
| `BIMCONTOUR_STORAGE_TOKEN` | Empty | Optional upload token in `Authorization: Bearer ...` or `X-Api-Key` |
| `BIMCONTOUR_STORAGE_MAX_CHUNK_ROWS` | `5000` | Max rows per chunk |
| `BIMCONTOUR_STORAGE_MAX_GEOMETRY_ITEMS` | `2000` | Max geometry items per request |

## API

See the [API reference](docs/API.md) for request examples and error codes.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health`, `/api/summary` | Health and storage totals |
| POST | `/api/exports` | Open an export |
| GET / DELETE | `/api/exports/:exportId` | Check status or abort an incomplete export |
| PUT | `/api/exports/:exportId/chunks/:index` | Upload element rows |
| PUT | `/api/exports/:exportId/geometry` | Upload geometry |
| POST | `/api/exports/:exportId/complete` | Publish the version |
| GET | `/api/models`, `/api/models/:id/versions` | List published models and versions |
| GET | `/api/versions/:id`, `/api/versions/:id/columns` | Get version metadata and field names |
| POST | `/api/versions/:id/table` | Read version rows with selected fields |
| GET | `/api/versions/:id/elements?elNum=...` | Look up one element's properties by number or GUID |
| GET | `/api/versions/:id/geometry` | Get geometry pages using `offset` and `limit` |

## Storage layout

Runtime files are in `BIMCONTOUR_STORAGE_DATA_DIR`, defaulting to the Git-ignored `data/` directory.

- `bimcontour-storage.sqlite` holds models, versions, element rows, and geometry.
- `exports/<versionId>/chunk-*.json` holds incomplete uploads. Publication or cancellation removes them.
- `storage.log` is a structured JSONL log.

The server sends no telemetry. The public repository and tests use synthetic examples.

## Community and license

[Contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Security Policy](SECURITY.md)

Node.js 22+ · Fastify 5 · better-sqlite3 · `node:test`. The code uses the [MIT license](LICENSE).
