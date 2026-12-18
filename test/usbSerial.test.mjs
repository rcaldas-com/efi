// Driver CDC-ACM contra um dispositivo WebUSB falso: confere os comandos de
// linha (baud, DTR/RTS), a leitura pulando pacote vazio e a escrita.
// Rodar: node --test  (Node 22+, sem dependências)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UsbSerialPort } from '../src/js/usbSerial.js';

function fakeDevice({ cdc = true, vendorId = 0x2341, incoming = [] } = {}) {
  const log = [];
  const queue = incoming.map((b) => new Uint8Array(b));
  const interfaces = cdc
    ? [
        { interfaceNumber: 0, alternates: [{ interfaceClass: 0x02, endpoints: [{ type: 'interrupt', direction: 'in', endpointNumber: 2 }] }] },
        { interfaceNumber: 1, alternates: [{ interfaceClass: 0x0a, endpoints: [
          { type: 'bulk', direction: 'out', endpointNumber: 4, packetSize: 64 },
          { type: 'bulk', direction: 'in', endpointNumber: 3, packetSize: 64 },
        ] }] },
      ]
    : [{ interfaceNumber: 0, alternates: [{ interfaceClass: 0xff, endpoints: [] }] }];
  return {
    vendorId, productId: 0x0042, log, configuration: null,
    async open() { log.push('open'); },
    async close() { log.push('close'); },
    async selectConfiguration(n) { this.configuration = { interfaces }; log.push(`config ${n}`); },
    async claimInterface(n) { log.push(`claim ${n}`); },
    async releaseInterface(n) { log.push(`release ${n}`); },
    async clearHalt() {},
    async controlTransferOut(setup, data) {
      log.push({ req: setup.request, value: setup.value, index: setup.index, data: data && [...new Uint8Array(data)] });
      return { status: 'ok' };
    },
    async transferIn(ep) {
      const next = queue.shift();
      if (!next) return new Promise(() => {}); // sem dado: fica pendente, como o real
      return { status: 'ok', data: new DataView(next.buffer) };
    },
    async transferOut(ep, data) { log.push({ out: ep, data: [...data] }); return { status: 'ok' }; },
  };
}

test('abre CDC-ACM: reivindica as duas interfaces, 115200 8N1, DTR+RTS', async () => {
  const dev = fakeDevice();
  const port = new UsbSerialPort(dev);
  await port.open({ baudRate: 115200 });
  assert.ok(dev.log.includes('claim 0') && dev.log.includes('claim 1'));
  const coding = dev.log.find((x) => x.req === 0x20);
  // 115200 = 0x0001C200 little endian, 1 stop (0), sem paridade (0), 8 bits
  assert.deepEqual(coding.data, [0x00, 0xc2, 0x01, 0x00, 0, 0, 8]);
  assert.equal(coding.index, 0);
  const lines = dev.log.find((x) => x.req === 0x22);
  assert.equal(lines.value, 3);
});

test('leitura pula pacote vazio e entrega os bytes', async () => {
  const dev = fakeDevice({ incoming: [[], [0x00, 0x51], [], [0x41]] });
  const port = new UsbSerialPort(dev);
  await port.open({ baudRate: 115200 });
  const reader = port.readable.getReader();
  assert.deepEqual([...(await reader.read()).value], [0x00, 0x51]);
  assert.deepEqual([...(await reader.read()).value], [0x41]);
  await reader.cancel();
  await port.close();
  assert.ok(dev.log.includes('close'));
});

test('escreve no endpoint bulk OUT', async () => {
  const dev = fakeDevice();
  const port = new UsbSerialPort(dev);
  await port.open({ baudRate: 115200 });
  const writer = port.writable.getWriter();
  await writer.write(new Uint8Array([0x51]));
  assert.deepEqual(dev.log.find((x) => x.out), { out: 4, data: [0x51] });
});

test('setSignals baixa DTR mantendo RTS (reset do gravador)', async () => {
  const dev = fakeDevice();
  const port = new UsbSerialPort(dev);
  await port.open({ baudRate: 115200 });
  await port.setSignals({ dataTerminalReady: false });
  const last = dev.log.filter((x) => x.req === 0x22).at(-1);
  assert.equal(last.value, 2);
});

test('CH340 dá erro com o nome do chip e fecha o dispositivo', async () => {
  const dev = fakeDevice({ cdc: false, vendorId: 0x1a86 });
  await assert.rejects(new UsbSerialPort(dev).open({ baudRate: 38400 }), /CH340/);
  assert.ok(dev.log.includes('close'));
});

test('reabre a mesma porta depois de fechar (reconexão) e volta a ler', async () => {
  const dev = fakeDevice({ incoming: [[0x01], [0x02]] });
  const port = new UsbSerialPort(dev);
  await port.open({ baudRate: 115200 });
  let reader = port.readable.getReader();
  assert.deepEqual([...(await reader.read()).value], [0x01]);
  await reader.cancel();
  await port.close();
  dev.log.length = 0;
  await port.open({ baudRate: 115200 });
  assert.ok(dev.log.includes('open') && dev.log.includes('claim 1'));
  reader = port.readable.getReader();
  assert.deepEqual([...(await reader.read()).value], [0x02]);
});
