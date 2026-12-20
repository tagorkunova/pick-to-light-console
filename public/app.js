const $ = selector => document.querySelector(selector);
const controls = {
  newOrder: $('#new-order'),
  example: $('#example'),
  journal: $('#open-journal'),
  orderChoice: $('#order-choice'),
  orderDialog: $('#order-dialog'),
  cellDialog: $('#cell-dialog'),
  journalDialog: $('#journal-dialog'),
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
  request: ['Запрос принят', 'blue'],
  assignment: ['Ячейки назначены', 'blue'],
  command: ['Команда подсветки', 'amber'],
  confirmation: ['Отбор подтверждён', 'green'],
  completed: ['Запрос собран', 'green'],
  error: ['Ошибка отправки', 'red']
};
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
let state;
let snapshot = '';
let orderId;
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
  $('#connection').classList.toggle('offline', !available);
  $('#mode-label').textContent = available ? (state?.mode === 'gateway' ? 'HTTP-шлюз' : 'Симуляция') : 'Нет связи';
  $('#connection-error').textContent = available ? '' : 'Сервер недоступен. Подключение будет проверено повторно.';
  $('#connection-error').classList.toggle('hidden', available);
  for (const button of [controls.newOrder, controls.example, controls.journal]) {
    button.disabled = !available;
  }
  controls.example.hidden = state?.mode === 'gateway';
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
    setConnection(true);
    const serialized = JSON.stringify(updated);
    if (serialized !== snapshot || force) {
      state = updated;
      snapshot = serialized;
      setConnection(true);
      render();
    }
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
  const cellTasks = activeTasks();
  const tasks = [...cellTasks.values()];
  const metrics = [
    ['Стеллажи', state.zone.racks.length, 'rack'],
    ['Ячейки в зоне', flatCells().length, 'cells'],
    ['Активная подсветка', tasks.filter(task => task.status === 'active').length, 'light'],
    ['Запросы в работе', new Set(tasks.map(task => task.orderId)).size, 'list']
  ];
  $('#metrics').innerHTML = metrics.map(([label, count, icon]) => `
    <div class="metric">
      <span class="metric-icon ${icon}" aria-hidden="true"></span>
      <div class="metric-body"><span>${label}</span><strong>${count}</strong></div>
    </div>`).join('');
  $('#racks').innerHTML = state.zone.racks.map(rack => renderRack(rack, cellTasks)).join('');
  const selectedOrder = state.orders.find(order => order.id === orderId) ?? state.orders[0];
  orderId = selectedOrder?.id;
  controls.orderChoice.innerHTML = state.orders.map(order => `
    <option value="${escapeHtml(order.id)}"${order.id === orderId ? ' selected' : ''}>${order.number}</option>`).join('');
  controls.orderChoice.disabled = !selectedOrder;
  renderOrder(selectedOrder);
  $('#events').innerHTML = renderEvents(state.events.slice(0, 5));
  if (controls.journalDialog.open) renderFullJournal();
  if (controls.cellDialog.open) renderCellDialog();
}

function renderRack(rack, cellTasks) {
  const active = rack.cells.filter(cell => cellTasks.get(cell.id)?.status === 'active').length;
  return `<article class="rack">
    <div class="rack-heading">
      <div><span class="rack-id">${rack.id}</span><h3>${rack.name}</h3></div>
      <span class="rack-count ${active ? 'lit' : ''}">${active} / ${rack.cells.length} в отборе</span>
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
    <span class="cell-top"><span>${cell.id}</span><i class="cell-lamp" aria-hidden="true"></i></span>
    <span class="cell-bottom"><span>${cell.sku}</span>${task ? `<strong>${task.quantity}</strong>` : ''}</span>
  </button>`;
}

function statusPill(status) {
  const [label, tone] = taskLabels[status];
  return `<span class="pill ${tone}"><i class="dot"></i>${label}</span>`;
}

function taskAction(task) {
  if (task.status === 'failed') {
    return `<button type="button" class="text-button" data-action="retry" data-task="${task.id}" ${pending.has(task.id) ? 'disabled' : ''}>Повторить</button>`;
  }
  if (task.status === 'active' && state.mode === 'simulation') {
    return `<button type="button" class="text-button" data-action="confirm" data-task="${task.id}" title="Имитирует нажатие кнопки на устройстве" ${pending.has(task.id) ? 'disabled' : ''}>Подтвердить</button>`;
  }
  return '<span class="muted">—</span>';
}

function renderOrder(order) {
  const summary = $('#order-summary');
  const tasks = $('#tasks');
  if (!order) {
    summary.innerHTML = '';
    tasks.innerHTML = '<tr><td colspan="5" class="empty">Запросов пока нет.</td></tr>';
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
      <td>${statusPill(task.status)}${task.error ? `<small class="row-error">${escapeHtml(task.error)}</small>` : ''}</td>
      <td>${taskAction(task)}</td>
    </tr>`).join('');
}

function renderEvents(events) {
  if (!events.length) return '<li class="empty">Событий пока нет.</li>';
  return events.map(event => {
    const [label, tone] = eventLabels[event.type];
    return `<li class="event">
      <i class="event-marker ${tone}" aria-hidden="true"></i>
      <div class="event-body"><strong>${label}</strong><span>${escapeHtml(event.text)}</span></div>
      <time datetime="${event.at}">${clock.format(new Date(event.at))}</time>
    </li>`;
  }).join('');
}

function renderFullJournal() {
  const filter = $('#event-filter').value;
  const events = filter === 'all' ? state.events : state.events.filter(event => event.type === filter);
  $('#all-events').innerHTML = renderEvents(events);
}

function renderCellDialog() {
  const cell = flatCells().find(item => item.id === cellId);
  if (!cell) return;
  const task = activeTasks().get(cellId);
  $('#cell-title').textContent = `Ячейка ${cell.id}`;
  $('#cell-subtitle').textContent = cell.title;
  $('#cell-details').innerHTML = `<dl class="cell-details">
    <div><dt>Артикул</dt><dd>${cell.sku}</dd></div>
    <div><dt>Устройство</dt><dd>${cell.deviceId}</dd></div>
    <div><dt>Остаток</dt><dd>${state.stock[cell.id]} шт.</dd></div>
    <div><dt>Состояние</dt><dd>${task ? statusPill(task.status) : '<span class="pill neutral">Свободна</span>'}</dd></div>
    ${task ? `<div><dt>К отбору</dt><dd>${task.quantity} шт.</dd></div>` : ''}
  </dl>${task ? `<div class="dialog-footer cell-footer">${taskAction(task)}</div>` : ''}`;
}

function newRow(item = {}) {
  const row = document.createElement('div');
  row.className = 'form-row';
  const options = flatCells().map(cell => `<option value="${cell.sku}" ${item.sku === cell.sku ? 'selected' : ''}>${cell.sku} — ${escapeHtml(cell.title)} (${state.stock[cell.id]} шт.)</option>`);
  row.innerHTML = `
    <select aria-label="Артикул товара" name="sku" required>
      <option value="">Выбери товар</option>${options.join('')}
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
    orderId = order.id;
    controls.orderDialog.close();
    await refresh(true);
    notify(`Запрос ${order.number} принят`);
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
controls.orderChoice.addEventListener('change', event => {
  orderId = event.target.value;
  renderOrder(state.orders.find(order => order.id === orderId));
});
controls.journal.addEventListener('click', () => {
  renderFullJournal();
  controls.journalDialog.showModal();
});
$('#event-filter').addEventListener('change', renderFullJournal);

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

function highlightView() {
  const view = window.location.hash || '#zone';
  for (const link of document.querySelectorAll('.navigation a')) {
    if (link.hash === view) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}

window.addEventListener('hashchange', highlightView);
highlightView();
refresh();
window.setInterval(refresh, 1500);
