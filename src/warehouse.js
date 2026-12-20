import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { demoItems, zone } from './catalog.js';

const cells = zone.racks.flatMap(({ cells }) => cells);
const bySku = new Map(cells.map(cell => [cell.sku, cell]));

export class InputError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function log(state, type, text, orderId, task = null) {
  state.events.unshift({
    id: randomUUID(),
    type,
    text,
    orderId,
    taskId: task?.id ?? null,
    cellId: task?.cellId ?? null,
    at: new Date().toISOString()
  });
  state.events = state.events.slice(0, 250);
}

function normalize(body) {
  if (!body || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > cells.length) {
    throw new InputError(400, 'Укажите от 1 до 18 строк заказа.');
  }
  const { requestId = randomUUID(), reference = '' } = body;
  if (typeof requestId !== 'string' || !/^[\w.-]{1,64}$/.test(requestId)) {
    throw new InputError(400, 'Некорректный идентификатор запроса.');
  }
  if (typeof reference !== 'string' || reference.length > 60) {
    throw new InputError(400, 'Обозначение запроса должно содержать до 60 символов.');
  }
  const quantities = new Map();
  for (const item of body.items) {
    const sku = typeof item?.sku === 'string' ? item.sku.trim().toUpperCase() : '';
    if (!bySku.has(sku)) throw new InputError(400, `Артикул ${sku || 'не указан'} не найден.`);
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 999) {
      throw new InputError(400, `Укажите целое количество от 1 до 999 для ${sku}.`);
    }
    quantities.set(sku, (quantities.get(sku) ?? 0) + item.quantity);
  }
  const items = [...quantities].sort(([first], [second]) => first.localeCompare(second));
  return { requestId, reference: reference.trim(), items };
}

function loadState(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {
      serial: 0,
      stock: Object.fromEntries(cells.map(cell => [cell.id, cell.initialStock])),
      orders: [],
      events: []
    };
  }
}

export function createWarehouse({ file, send, mode }) {
  mkdirSync(dirname(file), { recursive: true });
  let state = loadState(file);

  function update(change) {
    const updated = structuredClone(state);
    const result = change(updated);
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(updated), 'utf8');
    renameSync(temp, file);
    state = updated;
    return result;
  }

  function lookup(source, taskId) {
    for (const order of source.orders) {
      const task = order.tasks.find(candidate => candidate.id === taskId);
      if (task) return { order, task };
    }
    throw new InputError(404, 'Операция отбора не найдена.');
  }

  async function dispatch(task) {
    let deliveryError = '';
    try {
      await send({
        type: 'light.on',
        taskId: task.id,
        orderId: task.orderId,
        deviceId: task.deviceId,
        cellId: task.cellId,
        quantity: task.quantity
      });
    } catch (error) {
      deliveryError = error.message || 'Ошибка соединения со шлюзом.';
    }
    update(next => {
      const current = lookup(next, task.id).task;
      if (current.status !== 'sending') return;
      current.status = deliveryError ? 'failed' : 'active';
      current.error = deliveryError;
      if (deliveryError) {
        log(next, 'error', `${task.cellId}: ${deliveryError}`, task.orderId, task);
      } else {
        log(next, 'command', `${task.cellId} · отобрать ${task.quantity} шт.`, task.orderId, task);
      }
    });
  }

  async function create(body) {
    const { requestId, reference, items } = normalize(body);
    const signature = JSON.stringify([reference, items]);
    const existing = state.orders.find(order => order.id === requestId);
    if (existing) {
      if (existing.signature !== signature) throw new InputError(409, 'Запрос с таким идентификатором уже существует.');
      return { id: existing.id, number: existing.number, reused: true };
    }
    const busy = new Set(state.orders.flatMap(order => order.tasks)
      .filter(task => task.status !== 'confirmed')
      .map(task => task.cellId));
    const draft = items.map(([sku, quantity]) => {
      const cell = bySku.get(sku);
      if (quantity > state.stock[cell.id]) throw new InputError(409, `Недостаточный остаток ${sku} в ${cell.id}.`);
      if (busy.has(cell.id)) throw new InputError(409, `Ячейка ${cell.id} уже участвует в отборе.`);
      return {
        id: randomUUID(),
        orderId: requestId,
        cellId: cell.id,
        deviceId: cell.deviceId,
        sku,
        title: cell.title,
        quantity,
        status: 'sending',
        error: ''
      };
    });
    const created = update(next => {
      const number = `ЗК-${String(++next.serial).padStart(4, '0')}`;
      const order = { id: requestId, number, reference, signature, at: new Date().toISOString(), tasks: draft };
      next.orders.unshift(order);
      log(next, 'request', `Запрос ${number} · ${draft.length} поз.`, requestId);
      log(next, 'assignment', draft.map(task => task.cellId).join(' · '), requestId);
      return { id: requestId, number, reused: false };
    });
    await Promise.all(draft.map(dispatch));
    return created;
  }

  function confirm({ taskId, deviceId, source }) {
    const { order, task } = lookup(state, taskId);
    if (task.deviceId !== deviceId) throw new InputError(409, 'Устройство не соответствует операции отбора.');
    if (task.status === 'confirmed') return { status: task.status, reused: true };
    return update(next => {
      const current = lookup(next, taskId).task;
      next.stock[current.cellId] -= current.quantity;
      current.status = 'confirmed';
      current.confirmedAt = new Date().toISOString();
      current.error = '';
      log(next, 'confirmation', `${current.cellId} · ${current.quantity} шт. · ${source}`, order.id, current);
      if (order.tasks.every(item => item.id === taskId || item.status === 'confirmed')) {
        log(next, 'completed', `Запрос ${order.number} собран`, order.id);
      }
      return { status: current.status, reused: false };
    });
  }

  async function retry(taskId) {
    const { task } = lookup(state, taskId);
    if (task.status !== 'failed') throw new InputError(409, 'Повтор доступен после ошибки отправки.');
    update(next => {
      lookup(next, taskId).task.status = 'sending';
    });
    await dispatch(task);
  }

  function simulate(taskId) {
    if (mode !== 'simulation') throw new InputError(409, 'Подтверждение ожидается от шлюза.');
    const { task } = lookup(state, taskId);
    if (!['active', 'confirmed'].includes(task.status)) {
      throw new InputError(409, 'Ячейка пока не готова к отбору.');
    }
    return confirm({ taskId, deviceId: task.deviceId, source: 'симулятор' });
  }

  function snapshot() {
    const orders = state.orders.map(({ signature, ...order }) => order);
    return { zone, mode, stock: state.stock, orders, events: state.events, demoItems };
  }

  async function initialize() {
    const interrupted = state.orders.flatMap(order => order.tasks).filter(task => task.status === 'sending');
    if (interrupted.length) {
      update(next => {
        for (const task of interrupted) {
          const current = lookup(next, task.id).task;
          current.status = 'failed';
          current.error = 'Отправка прервана перезапуском.';
          log(next, 'error', `${task.cellId}: ${current.error}`, task.orderId, task);
        }
      });
    }
    if (mode === 'simulation' && state.serial === 0) {
      await create({ reference: 'Пример комплектации', items: demoItems });
    }
  }

  return { create, confirm, retry, simulate, snapshot, initialize };
}
