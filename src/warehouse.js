import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { demoItems, demoZone, zone as gatewayZone } from './catalog.js';
import { demoOrders } from './demo-orders.js';

export class InputError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function log(state, type, text, orderId, task = null, at = new Date().toISOString()) {
  state.events.unshift({
    id: randomUUID(),
    type,
    text,
    orderId,
    taskId: task?.id ?? null,
    cellId: task?.cellId ?? null,
    at
  });
}

function normalize(body, bySku) {
  if (!body || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > bySku.size) {
    throw new InputError(400, `Укажите от 1 до ${bySku.size} строк заказа.`);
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

function loadState(file, cells) {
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

function recordDelivery(state, task, error, at) {
  if (task.status !== 'sending') return;
  task.status = error ? 'failed' : 'active';
  task.error = error;
  if (error) {
    log(state, 'error', `${task.cellId}: ${error}`, task.orderId, task, at);
  } else {
    log(state, 'command', `${task.cellId} · отобрать ${task.quantity} шт.`, task.orderId, task, at);
  }
}

function recordConfirmation(state, order, task, source, at = new Date().toISOString()) {
  state.stock[task.cellId] -= task.quantity;
  task.status = 'confirmed';
  task.confirmedAt = at;
  task.error = '';
  log(state, 'confirmation', `${task.cellId} · ${task.quantity} шт. · ${source}`, order.id, task, at);
  if (order.tasks.every(item => item.status === 'confirmed')) {
    log(state, 'completed', `Запрос ${order.number} собран`, order.id, null, at);
  }
}

export function createWarehouse({ file, send, mode }) {
  const zone = mode === 'simulation' ? demoZone : gatewayZone;
  const cells = zone.racks.flatMap(rack => rack.cells);
  const bySku = new Map(cells.map(cell => [cell.sku, cell]));
  mkdirSync(dirname(file), { recursive: true });
  let state = loadState(file, cells);

  function update(change) {
    const updated = structuredClone(state);
    const result = change(updated);
    updated.events = updated.events.slice(0, 250);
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
      recordDelivery(next, lookup(next, task.id).task, deliveryError);
    });
  }

  function registerOrder(next, { requestId, reference, items }, at = new Date().toISOString()) {
    const busy = new Set(next.orders.flatMap(order => order.tasks)
      .filter(task => task.status !== 'confirmed')
      .map(task => task.cellId));
    const tasks = items.map(([sku, quantity]) => {
      const cell = bySku.get(sku);
      if (quantity > next.stock[cell.id]) throw new InputError(409, `Недостаточный остаток ${sku} в ${cell.id}.`);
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
    const number = `ЗК-${String(++next.serial).padStart(4, '0')}`;
    const order = { id: requestId, number, reference, signature: JSON.stringify([reference, items]), at, tasks };
    next.orders.unshift(order);
    log(next, 'request', `Запрос ${number} · ${tasks.length} поз.`, requestId, null, at);
    log(next, 'assignment', tasks.map(task => task.cellId).join(' · '), requestId, null, at);
    return order;
  }

  async function create(body) {
    const payload = normalize(body, bySku);
    const { requestId, reference, items } = payload;
    const existing = state.orders.find(order => order.id === requestId);
    if (existing) {
      if (existing.signature !== JSON.stringify([reference, items])) {
        throw new InputError(409, 'Запрос с таким идентификатором уже существует.');
      }
      return { id: existing.id, number: existing.number, reused: true };
    }
    const order = update(next => registerOrder(next, payload));
    await Promise.all(order.tasks.map(dispatch));
    return { id: order.id, number: order.number, reused: false };
  }

  function confirm({ taskId, deviceId, source }) {
    const { task } = lookup(state, taskId);
    if (task.deviceId !== deviceId) throw new InputError(409, 'Устройство не соответствует операции отбора.');
    if (task.status === 'confirmed') return { status: task.status, reused: true };
    return update(next => {
      const { order, task } = lookup(next, taskId);
      recordConfirmation(next, order, task, source);
      return { status: task.status, reused: false };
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

  function seedDemoOrders(next) {
    const now = Date.now();
    demoOrders.forEach(({ minutesAgo, reference, items, picked = items.length }, index) => {
      const requestId = `demo.catalog.v1.${index + 1}`;
      if (next.orders.some(order => order.id === requestId)) return;
      const start = now - minutesAgo * 60_000;
      const time = seconds => new Date(start + seconds * 1000).toISOString();
      const payload = normalize({ requestId, reference, items: items.map(([sku, quantity]) => ({ sku, quantity })) }, bySku);
      const order = registerOrder(next, payload, time(0));
      order.tasks.forEach((task, position) => recordDelivery(next, task, '', time(position + 1)));
      order.tasks.slice(0, picked).forEach((task, position) => {
        recordConfirmation(next, order, task, 'симулятор', time(22 + position * 19));
      });
    });
    next.events.sort((first, second) => second.at.localeCompare(first.at));
    next.demoDataInitialized = true;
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
    const missingStock = cells.filter(cell => !Object.hasOwn(state.stock, cell.id));
    const needsDemoOrders = mode === 'simulation' && !state.demoDataInitialized;
    if (missingStock.length || needsDemoOrders) {
      update(next => {
        for (const cell of missingStock) next.stock[cell.id] = cell.initialStock;
        if (needsDemoOrders) seedDemoOrders(next);
      });
    }
  }

  return { create, confirm, retry, simulate, snapshot, initialize };
}
