// Bluetooth SPP pelo WebSerial (HC-05/HC-06, ELM327 Bluetooth): o seletor
// pede só portas SPP, a sessão sabe que é Bluetooth, e o DeviceLink lembra
// e reabre a porta Bluetooth autorizada. Arquivo separado do deviceLink
// porque aqui existe navigator.serial (sem navigator.usb), o que muda a
// escolha WebUSB × WebSerial dos testes de USB.
// Rodar: node --test  (Node 22+, sem dependências)
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const SPP = '00001101-0000-1000-8000-00805f9b34fb';

function fakePort(info) {
  return {
    info,
    opened: null,
    getInfo() { return this.info; },
    async open(opts) {
      this.opened = opts;
      this.readable = new ReadableStream({ pull() { return new Promise(() => {}); } });
      this.writable = new WritableStream({ write() {} });
    },
    async close() { this.opened = null; },
  };
}

const serial = {
  ports: [],
  requests: [],
  next: null,
  listeners: {},
  async getPorts() { return this.ports; },
  async requestPort(opts) { this.requests.push(opts); return this.next; },
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
};
Object.defineProperty(globalThis.navigator, 'serial', { value: serial, configurable: true });

const { SerialSession } = await import('../src/js/serial.js');
const { DeviceLink } = await import('../src/js/deviceLink.js');
const { findGrantedPort, isBluetoothPort, matchesIdentity, portIdentity, SPP_UUID } = await import('../src/js/usbSerial.js');

const btPort = () => fakePort({ bluetoothServiceClassId: SPP });
const usbPort = () => fakePort({ usbVendorId: 0x2341, usbProductId: 0x0042 });

beforeEach(() => {
  store.clear();
  serial.ports = [];
  serial.requests = [];
  serial.next = null;
});

test('UUID do SPP em minúsculas (maiúsculas fazem o requestPort lançar)', () => {
  assert.equal(SPP_UUID, SPP);
});

test('porta Bluetooth × USB pelo getInfo', () => {
  assert.equal(isBluetoothPort(btPort()), true);
  assert.equal(isBluetoothPort(usbPort()), false);
  assert.deepEqual(portIdentity(btPort()), { transport: 'bt' });
  assert.equal(matchesIdentity({ transport: 'bt' }, btPort()), true);
  assert.equal(matchesIdentity({ transport: 'bt' }, usbPort()), false);
  assert.equal(matchesIdentity({ vendorId: 0x2341, productId: 0x0042, serialNumber: null }, btPort()), false);
});

test('sessão Bluetooth: seletor filtrado por SPP e marca a sessão', async () => {
  serial.next = btPort();
  const s = new SerialSession();
  await s.open(115200, undefined, null, true);
  assert.deepEqual(serial.requests[0], {
    filters: [{ bluetoothServiceClassId: SPP }],
    allowedBluetoothServiceClassIds: [SPP],
  });
  assert.equal(s.bluetooth, true);
  await s.close();
});

test('sessão USB pelo WebSerial não é Bluetooth', async () => {
  serial.next = usbPort();
  const s = new SerialSession();
  await s.open(115200, undefined, null, false);
  assert.deepEqual(serial.requests[0], {});
  assert.equal(s.bluetooth, false);
  await s.close();
});

test('reabre a porta Bluetooth autorizada, ignorando as USB', async () => {
  const bt = btPort();
  serial.ports = [usbPort(), bt];
  assert.equal(await findGrantedPort({ transport: 'bt' }), bt);
  serial.ports = [usbPort()];
  assert.equal(await findGrantedPort({ transport: 'bt' }), null);
});

function fakeManager() {
  return {
    opens: [],
    session: { port: null, isReading() { return this.port !== null; } },
    async open(port, bluetooth) {
      this.session.port = port || (bluetooth ? btPort() : usbPort());
      this.opens.push({ port, bluetooth });
    },
    async disconnect() { this.session.port = null; },
  };
}

function makeLink(manager, events) {
  return new DeviceLink({
    storageKey: 'test.bt',
    manager,
    setup: (port, bluetooth) => manager.open(port, bluetooth),
    retryMs: 5,
    onStatus: (t) => events.push(`status ${t}`),
    onUp: () => events.push('up'),
    onDown: () => events.push('down'),
  });
}

test('conectar por Bluetooth lembra o tipo e reabre ao recarregar', async () => {
  const events = [];
  const m1 = fakeManager();
  const link1 = makeLink(m1, events);
  await link1.connectNew(true);
  assert.deepEqual(m1.opens[0], { port: null, bluetooth: true });
  assert.equal(link1.bluetooth, true);
  assert.deepEqual(JSON.parse(store.get('test.bt')), { transport: 'bt' });

  // "recarga": link novo, mesma chave; a porta Bluetooth está autorizada
  const bt = btPort();
  serial.ports = [bt];
  const m2 = fakeManager();
  const link2 = makeLink(m2, events);
  await link2.restore();
  assert.equal(m2.opens[0].port, bt);
  assert.equal(link2.up, true);
});

test('sem a porta Bluetooth, avisa que espera o Bluetooth (não o cabo)', async () => {
  store.set('test.bt', JSON.stringify({ transport: 'bt' }));
  const events = [];
  const m = fakeManager();
  const link = makeLink(m, events);
  const p = link.reconnect();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(events.includes('status Aguardando o Bluetooth…'));
  await link.disconnect();
  await p;
});
