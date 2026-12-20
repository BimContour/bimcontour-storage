# BimContour Storage

Открытое локальное хранилище BIM-данных и REST API для выгрузок из Autodesk Revit. Часть
экосистемы BimContour: принимает данные от [BimContour Exporter](https://github.com/BimContour/bimcontour-exporter),
отдаёт их второму источнику [BimContour BI](https://github.com/BimContour/bimcontour-bi) и
[BimContour Viewer](https://github.com/BimContour/bimcontour-viewer). Не зависит от Tangl Cloud.

## Быстрый старт

Нужен **Node.js 22+**. Visual Studio не требуется: `better-sqlite3` ставится готовым бинарником.

```powershell
npm install
npm start            # http://127.0.0.1:8788
npm test             # API- и storage-тесты на временной БД
```

Проверка:

```powershell
curl http://127.0.0.1:8788/api/health
curl http://127.0.0.1:8788/api/summary
```

## Как это работает

1. **Выгрузка** — Revit-плагин открывает сессию `POST /api/exports`, загружает строки элементов
   порциями `PUT /api/exports/:id/chunks/:index`, при необходимости геометрию для 3D
   `PUT /api/exports/:id/geometry` и публикует версию `POST /api/exports/:id/complete`.
   Незавершённые и отменённые выгрузки в каталоге не видны.
2. **Версии** — модель определяется по `externalId` (ProjectGuid Revit). Повторная выгрузка того же
   проекта добавляет следующую версию; опубликованные версии неизменяемы. В каталоге всегда
   доступны все версии с номерами, количеством элементов, полей и геометрии.
3. **BI** — `BimContour BI` читает `/api/models`, `/api/versions/:id/columns` и
   `POST /api/versions/:id/table`, материализует снимок в собственный SQLite и считает отчёты.
4. **Viewer** — `GET /api/versions/:id/geometry` отдаёт постранично меши (`positions`, `indices`)
   или габаритные боксы (`bounds`) в метрах; каждый элемент содержит `guid`, `elNum`, `name`,
   `category`, так что выделение синхронизируется с таблицами BI.

Строки хранятся в форме, совместимой с полями BI: `Pars.Объем`, `Pars['KS_Номер корпуса']`,
`Pars.Тип.Pars['Описание по классификатору']`, `Boundings.Top`, `Materials.0.Volume` и т. д.
Хранилище не интерпретирует параметры — только валидирует форму и отдаёт запрошенные поля.

## Конфигурация

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `BIMCONTOUR_STORAGE_PORT` / `PORT` | `8788` | Порт HTTP API |
| `HOST` | `127.0.0.1` | Адрес прослушивания (локальный по умолчанию) |
| `BIMCONTOUR_STORAGE_DATA_DIR` | `./data` | Каталог SQLite, логов и staging-файлов выгрузок |
| `BIMCONTOUR_STORAGE_TOKEN` | пусто | Необязательный токен выгрузки (`Authorization: Bearer …` / `X-Api-Key`); чтение каталога остаётся локальным |
| `BIMCONTOUR_STORAGE_MAX_CHUNK_ROWS` | `5000` | Максимум строк в одной порции |
| `BIMCONTOUR_STORAGE_MAX_GEOMETRY_ITEMS` | `2000` | Максимум элементов геометрии в одном запросе |

## API

Полный контракт, коды ошибок и примеры — в [docs/API.md](docs/API.md). Кратко:

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/health`, `/api/summary` | Доступность и сводка хранилища |
| POST | `/api/exports` | Открыть сессию выгрузки модели |
| GET / DELETE | `/api/exports/:exportId` | Состояние / отмена незавершённой выгрузки |
| PUT | `/api/exports/:exportId/chunks/:index` | Загрузить порцию строк элементов |
| PUT | `/api/exports/:exportId/geometry` | Загрузить порцию геометрии для viewer |
| POST | `/api/exports/:exportId/complete` | Опубликовать версию |
| GET | `/api/models`, `/api/models/:id/versions` | Каталог опубликованных моделей и версий |
| GET | `/api/versions/:id`, `/api/versions/:id/columns` | Метаданные версии и каталог полей |
| POST | `/api/versions/:id/table` | Строки версии в форме, совместимой с BI (выбранные поля) |
| GET | `/api/versions/:id/elements?elNum=…` | Свойства одного элемента по номеру или GUID для панели свойств вьюера |
| GET | `/api/versions/:id/geometry` | Геометрия viewer постранично (`offset`, `limit`) |

## Хранение данных

Всё создаётся в `BIMCONTOUR_STORAGE_DATA_DIR` (по умолчанию `data/`, исключён из Git):

- `bimcontour-storage.sqlite` — модели, версии, строки элементов, геометрия;
- `exports/<versionId>/chunk-*.json` — staging-порции незавершённой выгрузки (удаляются после
  публикации или отмены);
- `storage.log` — структурный JSONL-журнал.

Сервер не отправляет телеметрию и не обращается к внешним сервисам. Публичный репозиторий не
содержит реальных моделей, токенов и проектных данных; тесты используют синтетические имена.

## Стек и лицензия

Node.js 22+ · Fastify 5 · better-sqlite3 · встроенный `node:test`. Код распространяется по
лицензии [MIT](LICENSE).
