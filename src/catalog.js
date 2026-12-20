const catalog = [
  ['LED-GN', 'Светодиод зелёный', 96],
  ['LED-RD', 'Светодиод красный', 84],
  ['RES-120', 'Резистор 120 Ом', 120],
  ['RES-220', 'Резистор 220 Ом', 110],
  ['BTN-06', 'Кнопка тактовая', 42],
  ['CAP-100', 'Конденсатор 100 нФ', 76],
  ['STM-103', 'Плата STM32F103', 18],
  ['CAN-230', 'Модуль CAN', 24],
  ['USB-TTL', 'Адаптер USB–UART', 17],
  ['DIS-07', 'Индикатор семисегментный', 22],
  ['PWR-05', 'Преобразователь 5 В', 16],
  ['SEN-01', 'Датчик положения', 32],
  ['JMP-MM', 'Перемычка штырь–штырь', 64],
  ['JMP-FM', 'Перемычка гнездо–штырь', 59],
  ['PCB-01', 'Макетная плата', 30],
  ['HDR-04', 'Штыревая гребёнка', 50],
  ['TRM-02', 'Клемма двухконтактная', 44],
  ['WIRE-05', 'Монтажный провод', 80]
];

export const zone = {
  id: 'A',
  label: 'Зона A',
  racks: ['Компоненты', 'Модули', 'Монтаж'].map((name, rackIndex) => {
    const id = `A-0${rackIndex + 1}`;
    const cells = catalog.slice(rackIndex * 6, (rackIndex + 1) * 6).map(([sku, title, initialStock], cellIndex) => ({
      id: `${id}-0${cellIndex + 1}`,
      deviceId: `ptl-${String(rackIndex * 6 + cellIndex + 1).padStart(2, '0')}`,
      sku,
      title,
      initialStock
    }));
    return { id, name, cells };
  })
};

export const demoItems = [
  { sku: 'RES-120', quantity: 4 },
  { sku: 'STM-103', quantity: 2 },
  { sku: 'TRM-02', quantity: 6 }
];
