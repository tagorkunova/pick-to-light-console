import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWarehouse, InputError } from './warehouse.js';

const port = Number(process.env.PTL_PORT ?? 3000);
const gatewayUrl = process.env.PTL_GATEWAY_URL ? new URL(process.env.PTL_GATEWAY_URL) : null;
if (gatewayUrl && !['http:', 'https:'].includes(gatewayUrl.protocol)) {
  throw new Error('PTL_GATEWAY_URL должен начинаться с http:// или https://.');
}
const mode = gatewayUrl ? 'gateway' : 'simulation';
const file = resolve(process.env.PTL_DATA_FILE ?? fileURLToPath(new URL(`../data/${mode}.json`, import.meta.url)));

async function send(command) {
  if (!gatewayUrl) return;
  let response;
  try {
    response = await fetch(gatewayUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(3000),
      redirect: 'error'
    });
  } catch {
    throw new Error('Шлюз недоступен или не ответил вовремя.');
  }
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Шлюз вернул HTTP ${response.status}.`);
}

const warehouse = createWarehouse({ file, send, mode });
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/orders', ['index.html', 'text/html; charset=utf-8']],
  ['/journal', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/fonts/pt-sans-regular.ttf', ['fonts/pt-sans-regular.ttf', 'font/ttf']],
  ['/fonts/pt-sans-bold.ttf', ['fonts/pt-sans-bold.ttf', 'font/ttf']],
  ['/favicon.ico', [null, null]]
]);

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new InputError(415, 'Ожидается тело application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 16_384) chunks.push(chunk);
  }
  if (size > 16_384) throw new InputError(413, 'Превышен допустимый размер запроса.');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InputError(400, 'Некорректный JSON.');
  }
}

const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && assets.has(pathname)) {
      const [name, contentType] = assets.get(pathname);
      if (!name) {
        response.writeHead(204).end();
        return;
      }
      const asset = await readFile(new URL(`../public/${name}`, import.meta.url));
      response.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      }).end(asset);
      return;
    }
    if (request.method === 'GET' && pathname === '/api/state') {
      return json(response, 200, warehouse.snapshot());
    }
    if (request.method === 'POST' && pathname === '/api/orders') {
      const order = await warehouse.create(await readJson(request));
      return json(response, order.reused ? 200 : 201, order);
    }
    if (request.method === 'POST' && pathname === '/api/device-events') {
      const event = await readJson(request);
      if (mode !== 'gateway') throw new InputError(409, 'Приложение работает в режиме симуляции.');
      if (event?.type !== 'pick.confirmed' || typeof event.taskId !== 'string' || typeof event.deviceId !== 'string') {
        throw new InputError(400, 'Ожидается событие pick.confirmed с идентификаторами операции и устройства.');
      }
      return json(response, 200, warehouse.confirm({ taskId: event.taskId, deviceId: event.deviceId, source: 'шлюз' }));
    }
    const action = /^\/api\/tasks\/([\w-]+)\/(confirm|retry)$/.exec(pathname);
    if (request.method === 'POST' && action) {
      const origin = request.headers.origin;
      if (origin && origin !== `http://${request.headers.host}`) {
        throw new InputError(403, 'Действие доступно с рабочего экрана.');
      }
      const [, taskId, operation] = action;
      if (operation === 'confirm') return json(response, 200, warehouse.simulate(taskId));
      await warehouse.retry(taskId);
      return json(response, 200, { ok: true });
    }
    json(response, 404, { error: 'Маршрут не найден.' });
  } catch (error) {
    if (error instanceof InputError) {
      json(response, error.status, { error: error.message });
    } else {
      console.error(error);
      json(response, 500, { error: 'Внутренняя ошибка сервера.' });
    }
  }
});

await warehouse.initialize();
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  console.log(`Pick-to-Light: http://127.0.0.1:${address.port}`);
});
