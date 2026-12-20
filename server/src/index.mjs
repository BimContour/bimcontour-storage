// BimContour Storage entry point: Fastify + SQLite, default http://127.0.0.1:8788.
import Fastify from 'fastify';
import { APP, HOST, PORT, ensureDirs } from './config.mjs';
import { openDb, closeDb } from './db.mjs';
import { registerRoutes, logRequestSummary } from './routes.mjs';
import { ApiError } from './errors.mjs';
import { closeLog, createLogger } from './log.mjs';
import * as store from './store.mjs';

const log = createLogger('server');
const startedAt = Date.now();

const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });

app.addHook('onRequest', async (req, reply) => {
  reply.header('Access-Control-Allow-Origin', '*');
  reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key');
  reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') reply.code(204).send();
});

app.addHook('onResponse', async (req, reply) => logRequestSummary(req, reply));

app.setErrorHandler((err, req, reply) => {
  if (err instanceof ApiError) {
    const body = { error: { code: err.code, message: err.message } };
    if (err.details) body.error.details = err.details;
    return reply.code(err.status).send(body);
  }
  if (err?.validation) return reply.code(400).send({ error: { code: 'bad_request', message: err.message } });
  if (Number(err?.statusCode) >= 400 && Number(err?.statusCode) < 500) {
    return reply.code(err.statusCode).send({ error: { code: err.code || 'bad_request', message: err.message } });
  }
  log.error(`необработанная ошибка ${req.method} ${req.url}`, { message: err?.message, stack: err?.stack });
  return reply.code(500).send({ error: { code: 'internal_error', message: err?.message || 'Внутренняя ошибка сервера' } });
});

async function main() {
  ensureDirs();
  openDb();
  await registerRoutes(app, startedAt);
  app.get('/', async () => ({
    app: APP.name,
    version: APP.version,
    message: 'BimContour Storage API',
    health: '/api/health',
    summary: '/api/summary',
    docs: 'docs/API.md',
  }));
  app.setNotFoundHandler((req, reply) => reply.code(404).send({
    error: { code: 'not_found', message: `Не найдено: ${req.method} ${req.url}` },
  }));
  await app.listen({ port: PORT, host: HOST });
  const url = `http://localhost:${PORT}`;
  log.info(`BimContour Storage запущен: ${url} (v${APP.version})`);
  console.log(`\nBimContour Storage API: ${url}/api  |  health: ${url}/api/health  |  summary: ${url}/api/summary\n`);
  console.log(`DB: ${JSON.stringify(store.status())}`);

  const shutdown = async (signal) => {
    log.info(`получен ${signal}, остановка сервера`);
    try { await app.close(); } catch { /* ignore */ }
    try { closeDb(); } catch { /* ignore */ }
    try { await closeLog(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (error) => log.error('unhandledRejection', { message: error?.message, stack: error?.stack }));
  process.on('uncaughtException', (error) => log.error('uncaughtException', { message: error?.message, stack: error?.stack }));
}

main().catch((error) => {
  log.error('не удалось запустить сервер', { message: error?.message, stack: error?.stack });
  console.error('FAILED TO START:', error?.message || error);
  process.exit(1);
});
