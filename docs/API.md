# REST API BimContour Storage

Базовый URL по умолчанию — `http://127.0.0.1:8788`. Формат JSON UTF-8. Ошибка имеет вид
`{"error":{"code":"…","message":"…","details"?:…}}` с HTTP-статусом 4xx/5xx.

Чтение каталога и версий локальное и не требует авторизации. Если на сервере задан
`BIMCONTOUR_STORAGE_TOKEN`, все методы `/api/exports…` требуют заголовок
`Authorization: Bearer <токен>` или `X-Api-Key: <токен>`; иначе отвечают `401 upload_unauthorized`.
Без настроенного токена выгрузка открыта (сервер слушает loopback).

## Служебные методы

| Метод | Путь | Ответ |
|---|---|---|
| GET | `/api/health` | `{ok:true, name:"BimContour Storage", version, uptimeSec}` |
| GET | `/api/summary` | `{models, versions, elements, geometryElements, uploading, updatedAt}` — только опубликованные версии |

## Выгрузка из Revit: пошаговый протокол

Идентификаторы `versionId`/`exportId` имеют вид `bcv-<uuid>`, `modelId` — `bc-<uuid>`.
`exportId` — это идентификатор создаваемой версии.

### 1. Начать выгрузку

`POST /api/exports`

```json
{
  "schemaVersion": 1,
  "model": { "name": "Демо-проект", "externalId": "revit-project:…", "fileName": "Demo.rvt" },
  "document": { "title": "Demo.rvt", "path": "C:\\Models\\Demo.rvt", "revitVersion": "2024" },
  "client": { "name": "BimContour.Revit.BiExport", "version": "0.1.0" }
}
```

`model.name` обязателен. `model.externalId` (ProjectGuid Revit) связывает повторные выгрузки с
одной моделью; без него каждая выгрузка создаёт новую модель. Ответ `201`:

```json
{
  "exportId": "bcv-…", "versionId": "bcv-…", "modelId": "bc-…", "modelName": "Демо-проект",
  "state": "uploading", "versionIndex": null, "chunks": 0, "rows": 0,
  "elements": 0, "fields": 0, "geometryElements": 0
}
```

Пока версия в состоянии `uploading`, в каталоге `/api/models` её нет.

### 2. Загрузить порцию строк

`PUT /api/exports/:exportId/chunks/:index` — `index` начинается с `0`, порции должны идти без
пропусков (можно в любом порядке, но завершение требует непрерывный набор `0…N-1`).

```json
{
  "rows": [
    {
      "Id": "123456", "Guid": "a1b2…", "ElementGuid": "a1b2…", "ElNum": 1, "IsRef": 0,
      "Name": "Стена 200 мм", "Type": "Стена 200 мм", "Category": "Стены",
      "Pars.Объем": "3.456", "Pars.Площадь": "17.28", "Pars.Длина": "8640",
      "Pars['KS_Номер корпуса']": "Корпус A",
      "Pars.Тип.Pars['Описание по классификатору']": "Наружные стены",
      "Boundings.Top": "3000", "Boundings.Bottom": "0",
      "Materials.0.Volume": "3.456"
    }
  ]
}
```

Обязательные поля строки: непустой `Guid` (уникальный в пределах порции и версии) и числовой
`ElNum`. Остальные поля произвольны; это ключи BI-полей. Базовые колонки (`Id`, `Guid`,
`ElementGuid`, `ElNum`, `IsRef`, `Name`, `Type`, `Category`, `ModelId`, `ModelName`,
`ModelVersionId`) не попадают в каталог полей конструктора.

Максимум строк в порции — `BIMCONTOUR_STORAGE_MAX_CHUNK_ROWS` (5000), тело — до 32 МБ.
Повторный `PUT` с тем же `index` до завершения идемпотентно заменяет порцию — это безопасный
retry после сетевого сбоя. Ответ: `{exportId, versionId, index, rows, totalRows, chunks, state}`.

### 3. (Необязательно) Загрузить геометрию для BimContour Viewer

`PUT /api/exports/:exportId/geometry` можно вызывать многократно до завершения; элементы
адресуются по `guid` и перезаписываются. Координаты — метры, оси Revit X/Y/Z.
У элемента должен быть либо меш (`positions` — плоский массив чисел, кратно 3, треугольники без
индексов; `indices` — необязательный массив индексов вершин, кратно 3), либо габаритный
параллелепипед (`bounds.min`, `bounds.max` — по три числа). Если в версии нет геометрии, BI и
отчёты работают, а viewer сообщает, что она не выгружена.

```json
{
  "items": [
    { "guid": "a1b2…", "positions": [0,0,0, 1,0,0, 0,1,0], "indices": [0,1,2] },
    { "guid": "c3d4…", "bounds": { "min": [0,0,0], "max": [0.2,4.0,3.0] } }
  ]
}
```

Ограничения: до `BIMCONTOUR_STORAGE_MAX_GEOMETRY_ITEMS` элементов в запросе (2000), тело до
32 МБ, до 300 000 вершин на элемент. Ответ: `{exportId, versionId, received, geometryElements, state}`.
Ошибки формы: `400 invalid_geometry`, слишком большая порция: `400 geometry_batch_too_large`.

### 4. Завершить и опубликовать версию

`POST /api/exports/:exportId/complete`

```json
{ "elementCount": 7881, "chunks": 32, "metadata": { "geometryExported": true } }
```

Сервер проверяет:

- порции образуют непрерывную последовательность `0…chunks-1` (иначе `409 upload_incomplete`);
- `elementCount` и `chunks`, если переданы, совпадают с загруженным (иначе `400 count_mismatch`);
- хотя бы одна порция строк или элемент геометрии загружены (иначе `400 empty_export`).

При успехе версия получает следующий `versionIndex` модели, состояние `completed`, а ответ
содержит `elements`, `fields`, `geometryElements`, `completedAt`, `modelId`, `modelName`.
Повторный вызов `complete` для уже завершённой версии идемпотентно возвращает тот же ответ.
Ошибка импорта (`422 import_failed`) переводит версию в `failed` и удаляет её staging-данные.

### 5. Отменить незавершённую выгрузку

`DELETE /api/exports/:exportId` → `{…, state:"aborted"}`. Завершённую версию отменить нельзя
(`409 export_completed`). Прерванные/отменённые/упавшие версии в каталоге не видны.

`GET /api/exports/:exportId` возвращает состояние сессии (требует токен, если он задан).

## Каталог опубликованных данных

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/models?search=&allVersions=1` | Модели с версиями. Без `allVersions=1` в `versions` только последняя; `latest` есть всегда. `updatedAt` — время последней публикации |
| GET | `/api/models/:modelId/versions` | Все завершённые версии модели, новые первыми |
| GET | `/api/versions/:versionId` | Метаданные версии + `fieldsList` |
| GET | `/api/versions/:versionId/columns` | `{versionId, items:[ "Pars.…", … ]}` — каталог полей для конструктора BI |
| GET | `/api/columns?modelVersionId=…` | То же, алиас в стиле BI |
| POST | `/api/versions/:versionId/table` | `{fields:[…]}` → `{rows:[…], isReady:true}`; фильтры и проекция полей на стороне хранилища |
| GET | `/api/versions/:versionId/elements?elNum=…` или `/elements/:guid` | Один элемент для панели свойств: `{guid, elNum, revitId, name, type, category, properties, propertiesCount}`; `properties` — все выгруженные поля `Pars.*`, `Materials.*`, `Boundings.*` |
| GET | `/api/versions/:versionId/geometry?offset=0&limit=5000` | `{versionId, modelId, total, offset, limit, items:[{guid, elNum, name, category, triangles, positions?, indices?, bounds?}]}` |

Объект версии в каталоге:

```json
{
  "id": "bcv-…", "versionIndex": 2, "date": "2026-12-21T10:00:00.000Z",
  "totalElementsCount": 7881, "status": "completed", "completedAt": "…",
  "elements": 7881, "fields": 42, "geometryElements": 7881
}
```

`/table` возвращает строки в форме `getTable`: базовые `Id`, `Guid`, `ElementGuid`, `Name`,
`Type`, `Category`, `ElNum`, `ModelId`, `ModelName`, `ModelVersionId`, `IsRef` и только
запрошенные поля из `data_json` (отсутствующие в строке ключи опускаются).

Коды ошибок каталога: `404 model_not_found`, `404 version_not_found`, `404 element_not_found`, `400 bad_request`.
