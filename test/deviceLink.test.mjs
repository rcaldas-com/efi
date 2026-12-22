// DeviceLink contra WebUSB falso: lembra o dispositivo, reconecta sozinho
// depois de leituras falhas ou ao recarregar, e esquece no Desconectar.
// Rodar: node --test  (Node 22+, sem dependências)
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// localStorage e navigator.usb falsos, antes de importar os módulos.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const usb = {
  devices: [],
  listeners: {},
  async getDevices() { return this.devices; },
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
};
Object.defineProperty(globalThis.navigator, 'usb', { value: usb, configurable: true });

const { DeviceLink } = await import('../src/js/deviceLink.js');
const { UsbSerialPort } = await import('../src/js/usbSerial.js');

const device = { vendorId: 0x2341, productId: 0x0042, serialNumber: 'ABC' };

function fakeManager() {
  return {
    opens: [],
    closes: 0,
    session: { port: null, reading: true, isReading() { return this.port !== null && this.reading; } },
    async open(port) {
      this.session.port = port || new UsbSerialPort(device); // null = "escolhido no seletor"
      this.opens.push(port);
    },
    async disconnect() { this.closes++; this.session.port = null; },
  };
}

function makeLink(manager, events, extra = {}) {
  return new DeviceLink({
    storageKey: 'test.device',
    manager,
    setup: (port) => manager.open(port),
    maxFailures: 3,
    retryMs: 5,
    ...extra,
    onStatus: (t) => events.push(`status ${t}`),
    onUp: () => events.push('up'),
    onDown: () => events.push('down'),
  });
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  store.clear();
  usb.devices = [];
});

test('conectar pelo seletor guarda o dispositivo', async () => {
  const m = fakeManager();
  const events = [];
  const link = makeLink(m, events);
  assert.equal(link.wanted, false);
  await link.connectNew();
  assert.deepEqual(JSON.parse(store.get('test.device')), device);
  assert.equal(link.up, true);
  assert.deepEqual(events, ['up']);
});

test('leituras falhas seguidas reabrem o mesmo dispositivo sem seletor', async () => {
  const m = fakeManager();
  const events = [];
  const link = makeLink(m, events);
  await link.connectNew();
  usb.devices = [{ ...device }];

  link.reportRead(false);
  link.reportRead(true); // uma boa zera a contagem
  link.reportRead(false);
  link.reportRead(false);
  assert.equal(m.opens.length, 1, 'ainda não chegou no limite');
  link.reportRead(false);
  await tick();

  assert.equal(m.opens.length, 2);
  assert.ok(m.opens[1] instanceof UsbSerialPort, 'reabriu com a porta achada, não pelo seletor');
  assert.equal(m.opens[1].device.serialNumber, 'ABC');
  assert.deepEqual(events.filter((e) => !e.startsWith('status')), ['up', 'down', 'up']);
});

test('leitura morta (app voltou pra frente) reconecta no check()', async () => {
  const m = fakeManager();
  const link = makeLink(m, []);
  await link.connectNew();
  usb.devices = [{ ...device }];
  link.check();
  assert.equal(m.opens.length, 1, 'leitura viva: nada a fazer');
  m.session.reading = false;
  link.check();
  await tick();
  assert.equal(m.opens.length, 2);
});

test('recarga da página: restore() reabre o lembrado, esperando o cabo', async () => {
  store.set('test.device', JSON.stringify(device));
  const m = fakeManager();
  const events = [];
  const link = makeLink(m, events);
  assert.equal(link.wanted, true);
  const done = link.restore();
  await tick();
  assert.equal(m.opens.length, 0);
  assert.ok(events.includes('status Aguardando o cabo USB…'));
  usb.devices = [{ vendorId: 0x2341, productId: 0x0042, serialNumber: 'OUTRO' }]; // outro Mega
  await tick();
  assert.equal(m.opens.length, 0, 'número de série diferente não serve');
  usb.devices.push({ ...device });
  await done;
  assert.equal(m.opens.length, 1);
  assert.equal(link.up, true);
});

test('Desconectar esquece e não reconecta mais', async () => {
  const m = fakeManager();
  const events = [];
  const link = makeLink(m, events);
  await link.connectNew();
  usb.devices = [{ ...device }];
  await link.disconnect();
  assert.equal(store.has('test.device'), false);
  assert.equal(link.wanted, false);
  for (let i = 0; i < 5; i++) link.reportRead(false);
  link.check();
  await tick();
  assert.equal(m.opens.length, 1);
  assert.deepEqual(events, ['up', 'down']);
});

test('cabo solto (evento disconnect) dispara reconexão', async () => {
  const m = fakeManager();
  const link = makeLink(m, []);
  await link.connectNew();
  for (const fn of usb.listeners.disconnect) fn({ device: { ...device } });
  await tick();
  assert.equal(link.up, false);
  usb.devices = [{ ...device }];
  await tick();
  assert.equal(link.up, true);
  await link.disconnect(); // encerra o laço de tentativas
});

test('abrir que trava (recarga do Android) desiste e tenta de novo', async () => {
  store.set('test.device', JSON.stringify(device));
  usb.devices = [{ ...device }];
  const m = fakeManager();
  const realOpen = m.open.bind(m);
  let hang = 2;
  m.open = (port) => (hang-- > 0 ? new Promise(() => {}) : realOpen(port)); // as 2 primeiras nunca respondem
  const events = [];
  const link = makeLink(m, events, { setupTimeoutMs: 15 });
  await link.restore();
  assert.equal(link.up, true, 'conectou na 3ª tentativa');
  assert.equal(m.opens.length, 1);
  assert.ok(events.some((e) => /falhou: abrir a porta: sem resposta/.test(e)), 'motivo aparece no status');
  assert.ok(events.includes('status Reconectando… (tentativa 3)'));
  await link.disconnect();
});

test('fechar que trava não prende a reconexão', async () => {
  const m = fakeManager();
  const link = makeLink(m, [], { closeTimeoutMs: 15 });
  await link.connectNew();
  usb.devices = [{ ...device }];
  m.disconnect = () => new Promise(() => {}); // close pendurado
  m.session.reading = false;
  link.check();
  await tick(80);
  assert.equal(m.opens.length, 2, 'reabriu mesmo com o close sem resposta');
  assert.equal(link.up, true);
});
