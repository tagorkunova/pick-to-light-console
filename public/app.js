const $ = selector => document.querySelector(selector);
const page = window.location.pathname;
const pageTitles = {
  '/': 'Зона комплектации A',
  '/orders': 'Запросы на отбор',
  '/journal': 'Журнал событий'
};
const controls = {
  newOrder: $('#new-order'),
  example: $('#example'),
  eventFilter: $('#event-filter'),
  orderDialog: $('#order-dialog'),
  cellDialog: $('#cell-dialog'),
  orderRows: $('#order-rows'),
  orderForm: $('#order-form'),
  orderError: $('#order-error'),
  sendOrder: $('#send-order'),
  toast: $('#toast')
};
const taskLabels = {
  sending: ['Отправка', 'neutral'],
  active: ['К отбору', 'amber'],
  confirmed: ['Подтверждено', 'green'],
  failed: ['Ошибка', 'red']
};
const eventLabels = {
  request: ['Запрос принят', 'neutral'],
  assignment: ['Ячейки назначены', 'neutral'],
  command: ['Команда подсветки', 'amber'],
  confirmation: ['Отбор подтверждён', 'green'],
  completed: ['Запрос собран', 'green'],
  error: ['Ошибка отправки', 'red']
};
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const calendar = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short' });
let state;
let snapshot = '';
let orderId = new URLSearchParams(window.location.search).get('order');
let cellId;
let requestId;
let lastPayload;
let toastTimer;
let loading = false;
let currentRevision = 0;
const pending = new Set();

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function notify(message, tone = 'success') {
  window.clearTimeout(toastTimer);
  controls.toast.textContent = message;
  controls.toast.className = `toast ${tone}`;
  toastTimer = window.setTimeout(() => controls.toast.classList.add('hidden'), 4200);
}

function setConnection(available) {
  const usesGateway = state?.mode === 'gateway';
  $('#connection').classList.toggle('hidden', !available || !usesGateway);
  $('#connection-error').textContent = available ? '' : 'Сервер недоступен. Подключение будет проверено повторно.';
  $('#connection-error').classList.toggle('hidden', available);
  for (const control of [controls.newOrder, controls.example, controls.eventFilter]) {
    control.disabled = !available;
  }
  controls.example.hidden = usesGateway;
}

async function api(url, data) {
  const options = data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  };
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(6000) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Запрос не выполнен.');
  return value;
}

async function refresh(force = false) {
  if (loading && !force) return;
  const revision = ++currentRevision;
  loading = true;
  try {
    const updated = await api('/api/state');
    if (revision !== currentRevision) return;
    const serialized = JSON.stringify(updated);
    if (serialized !== snapshot || force) {
      state = updated;
      snapshot = serialized;
      render();
    }
    setConnection(true);
  } catch {
    if (revision === currentRevision) setConnection(false);
  } finally {
    if (revision === currentRevision) loading = false;
  }
}

function flatCells() {
  return state.zone.racks.flatMap(rack => rack.cells);
}

function activeTasks() {
  return new Map(state.orders.flatMap(order => order.tasks)
    .filter(task => task.status !== 'confirmed')
    .map(task => [task.cellId, task]));
}

function render() {
  if (page === '/') renderZone();
  if (page === '/orders') renderOrders();
  if (page === '/journal') renderJournal();
  if (controls.cellDialog.open) renderCellDialog();
}

function renderZone() {
  const cellTasks = activeTasks();
  const tasks = [...cellTasks.values()];
  const metrics = [
    ['Ячеек в зоне', flatCells().length],
    ['Подсвечено', tasks.filter(task => task.status === 'active').length],
    ['Запросов в работе', new Set(tasks.map(task => task.orderId)).size]
  ];
  $('#metrics').innerHTML = metrics.map(([label, count]) => `<span>${label}: <strong>${count}</strong></span>`).join('');
  $('#racks').innerHTML = state.zone.racks.map(rack => renderRack(rack, cellTasks)).join('');
}

function orderUrl(id) {
  return `/orders?${new URLSearchParams({ order: id })}`;
}

function renderOrders() {
  const selectedOrder = state.orders.find(order => order.id === orderId) ?? state.orders[0];
  orderId = selectedOrder?.id;
  $('#order-list').innerHTML = state.orders.map(order => {
    const confirmed = order.tasks.filter(task => task.status === 'confirmed').length;
    return `<li><a class="order-link" href="${orderUrl(order.id)}"${order.id === orderId ? ' aria-current="true"' : ''}>
      <strong>${order.number}</strong>
      <span class="order-tally">${confirmed} из ${order.tasks.length}</span>
      ${order.reference ? `<span class="order-reference">${escapeHtml(order.reference)}</span>` : ''}
    </a></li>`;
  }).join('') || '<li class="empty">Запросов пока нет.</li>';
  renderOrder(selectedOrder);
}

function renderRack(rack, cellTasks) {
  const active = rack.cells.filter(cell => cellTasks.get(cell.id)?.status === 'active').length;
  return `<article class="rack">
    <div class="rack-heading">
      <div><span class="rack-id">${rack.id}</span><h3>${rack.name}</h3></div>
      ${active ? `<span class="rack-count">К отбору: <strong>${active}</strong></span>` : ''}
    </div>
    <div class="cells">${rack.cells.map(cell => renderCell(cell, cellTasks.get(cell.id))).join('')}</div>
  </article>`;
}

function renderCell(cell, task) {
  const status = task?.status ?? 'idle';
  const stateLabel = task ? taskLabels[status][0] : 'Свободна';
  const details = task ? `${stateLabel}, ${task.quantity} шт.` : stateLabel;
  return `<button type="button" class="cell ${status}" data-cell="${cell.id}"
      aria-label="${cell.id} — ${escapeHtml(cell.title)}, ${details}">
    <span class="cell-top"><span class="cell-address">${cell.id}</span>${task ? `<strong class="quantity-display">${task.quantity}</strong>` : ''}</span>
    <span class="cell-name">${escapeHtml(cell.title)}</span>
    <span class="cell-sku">${cell.sku}</span>
  </button>`;
}

function taskStatus(status) {
  const [label, tone] = taskLabels[status];
  return `<span class="task-status ${tone}">${label}</span>`;
}

function taskAction(task) {
  if (task.status === 'failed') {
    return `<button type="button" class="text-button" data-action="retry" data-task="${task.id}" ${pending.has(task.id) ? 'disabled' : ''}>Повторить</button>`;
  }
  if (task.status === 'active' && state.mode === 'simulation') {
    return `<button type="button" class="text-button" data-action="confirm" data-task="${task.id}" title="Имитирует нажатие кнопки на устройстве" ${pending.has(task.id) ? 'disabled' : ''}>Подтвердить</button>`;
  }
  return '';
}

function renderOrder(order) {
  const summary = $('#order-summary');
  const tasks = $('#tasks');
  if (!order) {
    summary.innerHTML = '';
    tasks.innerHTML = '<tr><td colspan="5" class="empty">Здесь появятся позиции нового запроса.</td></tr>';
    return;
  }
  const picked = order.tasks.filter(task => task.status === 'confirmed').length;
  const total = order.tasks.length;
  const done = picked === total;
  summary.innerHTML = `<div class="order-meta">
    <div><strong>${order.number}</strong><span>${escapeHtml(order.reference || 'Комплектация')}</span></div>
    <span class="order-stage ${done ? 'done' : ''}">${done ? 'Собран' : 'В работе'}</span>
  </div>
  <div class="progress-label"><span>Подтверждено позиций</span><strong>${picked} из ${total}</strong></div>
  <progress max="${total}" value="${picked}" aria-label="Подтверждено позиций"></progress>`;
  tasks.innerHTML = order.tasks.map(task => `
    <tr>
      <td><span class="item-title">${escapeHtml(task.title)}</span><span class="item-sku">${task.sku}</span></td>
      <td><button class="cell-link" type="button" data-cell="${task.cellId}">${task.cellId}</button></td>
      <td class="quantity">${task.quantity}</td>
      <td>${taskStatus(task.status)}${task.error ? `<small class="row-error">${escapeHtml(task.error)}</small>` : ''}</td>
      <td>${taskAction(task) || '<span class="muted">—</span>'}</td>
    </tr>`).join('');
}

function renderJournal() {
  const filter = controls.eventFilter.value;
  const events = filter === 'all' ? state.events : state.events.filter(event => event.type === filter);
  const count = `Показано: ${events.length} из ${state.events.length}`;
  const eventCount = $('#event-count');
  if (eventCount.textContent !== count) eventCount.textContent = count;
  $('#events').innerHTML = events.map(event => {
    const [label, tone] = eventLabels[event.type];
    const date = new Date(event.at);
    return `<li class="event ${tone}">
      <div class="event-body"><strong>${label}</strong><span>${escapeHtml(event.text)}</span></div>
      <time datetime="${event.at}"><span>${calendar.format(date)}</span> <span>${clock.format(date)}</span></time>
    </li>`;
  }).join('') || `<li class="empty">${filter === 'all' ? 'Событий пока нет.' : 'Событий по этому фильтру нет.'}</li>`;
}

function renderCellDialog() {
  const cell = flatCells().find(item => item.id === cellId);
  if (!cell) return;
  const task = activeTasks().get(cellId);
  const orderLink = task && page === '/' ? `<a class="button secondary compact" href="${orderUrl(task.orderId)}">Открыть запрос</a>` : '';
  const action = task ? taskAction(task) : '';
  $('#cell-title').textContent = `Ячейка ${cell.id}`;
  $('#cell-subtitle').textContent = cell.title;
  $('#cell-details').innerHTML = `<dl class="cell-details">
    <div><dt>Артикул</dt><dd>${cell.sku}</dd></div>
    <div><dt>Устройство</dt><dd>${cell.deviceId}</dd></div>
    <div><dt>Остаток</dt><dd>${state.stock[cell.id]} шт.</dd></div>
    <div><dt>Состояние</dt><dd>${task ? taskStatus(task.status) : '<span class="task-status neutral">Свободна</span>'}</dd></div>
    ${task ? `<div><dt>К отбору</dt><dd>${task.quantity} шт.</dd></div>` : ''}
  </dl>${orderLink || action ? `<div class="dialog-footer cell-footer">${orderLink}${action}</div>` : ''}`;
}

function newRow(item = {}) {
  const row = document.createElement('div');
  row.className = 'form-row';
  const options = flatCells().map(cell => `<option value="${cell.sku}" ${item.sku === cell.sku ? 'selected' : ''}>${cell.sku} — ${escapeHtml(cell.title)} (${state.stock[cell.id]} шт.)</option>`);
  row.innerHTML = `
    <select aria-label="Артикул товара" name="sku" required>
      <option value="">Выберите товар</option>${options.join('')}
    </select>
    <input type="number" aria-label="Количество" name="quantity" min="1" max="999" value="${item.quantity ?? 1}" required>
    <button type="button" class="close-button remove-item" data-remove aria-label="Удалить позицию">×</button>`;
  controls.orderRows.append(row);
  updateRowButtons();
}

function updateRowButtons() {
  const count = controls.orderRows.children.length;
  for (const button of controls.orderRows.querySelectorAll('[data-remove]')) button.disabled = count < 2;
  $('#add-item').disabled = count >= flatCells().length;
}

function openOrder(example) {
  if (!state) return;
  controls.orderForm.reset();
  controls.orderRows.replaceChildren();
  controls.orderError.classList.add('hidden');
  $('#reference').value = example ? 'Пример комплектации' : '';
  requestId = undefined;
  lastPayload = '';
  const firstFree = new Set(activeTasks().keys());
  const catalog = flatCells();
  const samples = state.demoItems.filter(item => {
    const cell = catalog.find(candidate => candidate.sku === item.sku);
    return !firstFree.has(cell.id) && state.stock[cell.id] >= item.quantity;
  });
  const fallback = catalog.find(cell => !firstFree.has(cell.id) && state.stock[cell.id] > 0);
  if (example && samples.length) samples.forEach(newRow);
  else newRow(example && fallback ? { sku: fallback.sku, quantity: 1 } : {});
  controls.orderDialog.showModal();
  controls.orderRows.querySelector('select').focus();
}

async function submitOrder(event) {
  event.preventDefault();
  if (controls.sendOrder.disabled) return;
  const items = [...controls.orderRows.children].map(row => ({
    sku: row.querySelector('select').value,
    quantity: Number(row.querySelector('input').value)
  }));
  const payload = { reference: $('#reference').value.trim(), items };
  const key = JSON.stringify(payload);
  if (key !== lastPayload) requestId = crypto.randomUUID();
  lastPayload = key;
  controls.orderError.classList.add('hidden');
  controls.sendOrder.disabled = true;
  controls.sendOrder.textContent = 'Отправка…';
  try {
    const order = await api('/api/orders', { ...payload, requestId });
    controls.orderDialog.close();
    window.location.assign(orderUrl(order.id));
  } catch (error) {
    controls.orderError.textContent = error.message;
    controls.orderError.classList.remove('hidden');
  } finally {
    controls.sendOrder.disabled = false;
    controls.sendOrder.textContent = 'Отправить запрос';
  }
}

async function handleTask(button) {
  const { action, task } = button.dataset;
  if (pending.has(task)) return;
  pending.add(task);
  button.disabled = true;
  try {
    await api(`/api/tasks/${task}/${action}`, {});
    await refresh(true);
    if (action === 'confirm') notify('Отбор подтверждён');
  } catch (error) {
    notify(error.message, 'error');
  } finally {
    pending.delete(task);
    render();
  }
}

controls.newOrder.addEventListener('click', () => openOrder(false));
controls.example.addEventListener('click', () => openOrder(true));
controls.orderForm.addEventListener('submit', submitOrder);
$('#add-item').addEventListener('click', () => newRow());
controls.eventFilter.addEventListener('change', renderJournal);

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if ('close' in button.dataset) button.closest('dialog').close();
  if ('remove' in button.dataset) {
    button.closest('.form-row').remove();
    updateRowButtons();
  }
  if (button.dataset.cell && state) {
    cellId = button.dataset.cell;
    renderCellDialog();
    controls.cellDialog.showModal();
  }
  if (button.dataset.action) handleTask(button);
});

document.title = `${pageTitles[page]} | Pick-to-Light`;
$('#page-title').textContent = pageTitles[page];
$('#page-header').hidden = false;
$('#order-actions').hidden = page === '/journal';
document.querySelector(`[data-page="${page}"]`).hidden = false;
document.querySelector(`.navigation a[href="${page}"]`).setAttribute('aria-current', 'page');
window.addEventListener('pageshow', event => {
  if (event.persisted) refresh();
});
refresh();
window.setInterval(refresh, 1500);
