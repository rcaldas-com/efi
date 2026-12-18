// Configuração do HC-05/HC-06 pela ECU (btConfig.js + comando 'Y' do
// firmware BT_AT_CONFIG), com ECU e módulos simulados.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BtConfigurator, buildRequest, parseResponse, validateName, validatePin, describe, STATUS,
} from '../src/js/btConfig.js';
import { SpeeduinoManager, findFrame } from '../src/js/speeduino.js';

const BAUDS = [9600, 19200, 38400, 57600, 115200];

/** Decodifica o 'Y' como o btAtParse do firmware. */
function parseY(p) {
  assert.equal(p[0], 0x59);
  assert.equal(p[1], 1);
  assert.equal(p.length, 9 + p[8]);
  return {
    key: !!(p[2] & 1),
    baud: BAUDS[p[3]],
    waitMs: p[4] | (p[5] << 8),
    timeoutMs: p[6] | (p[7] << 8),
    text: new TextDecoder().decode(p.slice(9)),
  };
}

/** ECU simulada: entrega cada troca ao módulo e embala a resposta. */
function fakeEcu(module, { status = STATUS.OK, unknown = false, drop = 0 } = {}) {
  const ecu = {
    sent: [],
    async sendCommandScan(payload) {
      if (unknown) return new Uint8Array([0x83]);
      if (drop > 0) { drop--; return null; }
      const req = parseY(payload);
      ecu.sent.push(req);
      if (status !== STATUS.OK) return new Uint8Array([0, status]);
      const rx = req.timeoutMs > 0 ? module.exchange(req) : (module.exchange(req), '');
      return new Uint8Array([0, STATUS.OK, ...new TextEncoder().encode(rx)]);
    },
  };
  return ecu;
}

/** HC-05: mini AT com KEY alto na velocidade atual; AT completo a 38400
 * se reiniciar com o KEY alto. */
class Hc05 {
  constructor({ uart = 9600, version = '2.0-20100601', name = 'HC-05', pswd = '1234' } = {}) {
    Object.assign(this, { uart, version, name, pswd, mode: 'data', pendingUart: null, role: '0' });
  }

  exchange({ key, baud, text, timeoutMs }) {
    const inAt = this.mode === 'full' ? baud === 38400 : key && baud === this.uart;
    if (!inAt || !text.endsWith('\r\n')) return '';
    const cmd = text.trim();
    const v3 = this.version.startsWith('3.');
    let m;
    if (cmd === 'AT') return 'OK\r\n';
    if (cmd === 'AT+VERSION?') return `+VERSION:${this.version}\r\nOK\r\n`;
    if (cmd === 'AT+NAME?') return `+NAME:${this.name}\r\nOK\r\n`;
    if (cmd === 'AT+PSWD?') return v3 ? 'ERROR:(0)\r\n' : `+PSWD:${this.pswd}\r\nOK\r\n`;
    if (cmd === 'AT+PIN?') return `+PIN:"${this.pswd}"\r\nOK\r\n`;
    if (cmd === 'AT+UART?') return `+UART:${this.pendingUart ?? this.uart},0,0\r\nOK\r\n`;
    if (cmd === 'AT+ROLE?') return `+ROLE:${this.role}\r\nOK\r\n`;
    if (cmd === 'AT+ROLE=0') { this.role = '0'; return 'OK\r\n'; }
    if ((m = /^AT\+NAME=(.+)$/.exec(cmd))) { this.name = m[1]; return 'OK\r\n'; }
    if ((m = v3 ? /^AT\+PSWD="(\d{4})"$/.exec(cmd) : /^AT\+PSWD=(\d{4})$/.exec(cmd))) { this.pswd = m[1]; return 'OK\r\n'; }
    if ((m = /^AT\+UART=(\d+),0,0$/.exec(cmd))) { this.pendingUart = +m[1]; return 'OK\r\n'; }
    if (cmd === 'AT+RESET') {
      if (this.pendingUart) { this.uart = this.pendingUart; this.pendingUart = null; }
      // timeout 0: o firmware solta o KEY antes de o módulo reiniciar
      this.mode = key && timeoutMs > 0 && this.keyHeldOnReset !== false ? 'full' : 'data';
      if (this.forceFullOnReset && this.mode === 'data' && key) { this.mode = 'full'; this.forceFullOnReset = false; }
      return 'OK\r\n';
    }
    return 'ERROR:(0)\r\n';
  }
}

/** HC-06 linvor (sem CR/LF) ou clone com CR/LF. Ignora o KEY. */
class Hc06 {
  constructor({ baud = 9600, crlf = false, name = 'linvor', pin = '1234' } = {}) {
    Object.assign(this, { baud, crlf, name, pin });
  }

  exchange({ baud, text }) {
    if (baud !== this.baud) return '';
    const hasCrlf = text.endsWith('\r\n');
    if (hasCrlf !== this.crlf) return '';
    const cmd = text.trim();
    let m;
    if (cmd === 'AT') return 'OK';
    if (cmd === 'AT+VERSION') return 'OKlinvorV1.8';
    if ((m = /^AT\+NAME(.+)$/.exec(cmd))) { this.name = m[1]; return 'OKsetname'; }
    if ((m = /^AT\+PIN(\d{4})$/.exec(cmd))) { this.pin = m[1]; return 'OKsetPIN'; }
    if (cmd === 'AT+BAUD8') { this.baud = 115200; return 'OK115200'; }
    return '';
  }
}

const cfg = (ecu) => new BtConfigurator(ecu, { sleepFn: async () => {} });

test('buildRequest segue o formato do bt_at.h', () => {
  const p = buildRequest({ text: 'AT\r\n', baud: 38400, key: true, waitMs: 300, timeoutMs: 1000 });
  assert.deepEqual([...p], [0x59, 1, 1, 2, 300 & 0xff, 300 >> 8, 1000 & 0xff, 1000 >> 8, 4, 0x41, 0x54, 13, 10]);
  assert.throws(() => buildRequest({ baud: 4800 }));
  assert.throws(() => buildRequest({ text: 'x'.repeat(65) }));
  assert.throws(() => buildRequest({ timeoutMs: 3001 }));
});

test('parseResponse: firmware sem a opção e status', () => {
  assert.throws(() => parseResponse(new Uint8Array([0x83])), /BT_AT_CONFIG/);
  assert.throws(() => parseResponse(null), /não respondeu/);
  assert.deepEqual(parseResponse(new Uint8Array([0, 0, 0x4f, 0x4b])), { status: 0, text: 'OK' });
});

test('validação de nome e PIN', () => {
  assert.ok(validateName('Omega22_ECU'));
  assert.ok(!validateName('com espaço'));
  assert.ok(!validateName('x'.repeat(21)));
  assert.ok(validatePin('0000'));
  assert.ok(!validatePin('12345'));
});

test('HC-05 de fábrica (9600): detecta e configura', async () => {
  const mod = new Hc05();
  const c = cfg(fakeEcu(mod));
  const info = await c.detect();
  assert.equal(info.type, 'HC-05');
  assert.equal(info.baud, 9600);
  assert.equal(info.name, 'HC-05');
  assert.equal(info.pin, '1234');
  assert.match(describe(info), /HC-05 a 9600/);
  const r = await c.configure(info, { name: 'Omega22', pin: '4321' });
  assert.ok(r.verified, r.message);
  assert.equal(mod.mode, 'data');
  assert.equal(mod.uart, 115200);
  assert.equal(mod.name, 'Omega22');
  assert.equal(mod.pswd, '4321');
});

test('HC-05 3.x: senha com aspas e leitura pelo AT+PIN?', async () => {
  const mod = new Hc05({ version: '3.0-20170601', uart: 115200, pswd: '0000' });
  const c = cfg(fakeEcu(mod));
  const info = await c.detect();
  assert.ok(info.v3);
  assert.equal(info.pin, '0000');
  const r = await c.configure(info, { name: 'Spd', pin: '9876' });
  assert.ok(r.verified, r.message);
  assert.equal(mod.pswd, '9876');
});

test('HC-05 que reinicia no AT completo: 2º reset com KEY baixo', async () => {
  const mod = new Hc05({ uart: 38400 });
  mod.forceFullOnReset = true;
  const ecu = fakeEcu(mod);
  const r = await cfg(ecu).configure(await cfg(ecu).detect(), { name: 'X', pin: '1111' });
  assert.ok(r.verified, r.message);
  assert.equal(mod.mode, 'data');
  const resets = ecu.sent.filter((s) => s.text === 'AT+RESET\r\n');
  assert.equal(resets.length, 2);
  assert.equal(resets[1].key, false);
});

test('HC-06 linvor: sem CR/LF, AT+BAUD8 e conferência a 115200', async () => {
  const mod = new Hc06();
  const c = cfg(fakeEcu(mod));
  const info = await c.detect();
  assert.deepEqual(info, { type: 'HC-06', baud: 9600, crlf: false, version: 'linvorV1.8' });
  const r = await c.configure(info, { name: 'Omega', pin: '2468' });
  assert.ok(r.verified, r.message);
  assert.deepEqual([mod.name, mod.pin, mod.baud], ['Omega', '2468', 115200]);
});

test('HC-06 com CR/LF já a 115200: não manda AT+BAUD', async () => {
  const mod = new Hc06({ baud: 115200, crlf: true });
  const ecu = fakeEcu(mod);
  const c = cfg(ecu);
  const info = await c.detect();
  assert.equal(info.crlf, true);
  await c.configure(info, { name: 'A', pin: '1357' });
  assert.ok(!ecu.sent.some((s) => s.text.startsWith('AT+BAUD')));
  assert.equal(mod.name, 'A');
});

test('HC-06 não é confundido com HC-05 (KEY alto não muda nada nele)', async () => {
  const mod = new Hc06({ crlf: true });
  const info = await cfg(fakeEcu(mod)).detect();
  assert.equal(info.type, 'HC-06');
});

test('sem módulo: erro claro; motor girando e firmware antigo param na hora', async () => {
  await assert.rejects(cfg(fakeEcu({ exchange: () => '' })).detect(), /nenhum módulo respondeu/);
  const running = fakeEcu(new Hc05(), { status: STATUS.ENGINE_RUNNING });
  await assert.rejects(cfg(running).detect(), /desligue o motor/);
  assert.equal(running.sent.length, 1);
  await assert.rejects(cfg(fakeEcu(new Hc05(), { unknown: true })).detect(), /BT_AT_CONFIG/);
});

test('KEY indisponível (D3 em uso): pula o HC-05 e ainda acha HC-06', async () => {
  const mod = new Hc06();
  const ecu = fakeEcu(mod);
  const orig = ecu.sendCommandScan;
  ecu.sendCommandScan = async (p) => (p[2] & 1 ? new Uint8Array([0, STATUS.KEY_UNAVAILABLE]) : orig(p));
  const info = await cfg(ecu).detect();
  assert.equal(info.type, 'HC-06');
});

test('uma resposta perdida é repetida', async () => {
  const info = await cfg(fakeEcu(new Hc05({ uart: 115200 }), { drop: 1 })).detect();
  assert.equal(info.baud, 115200);
});

test('nome/PIN inválidos não mandam nada', async () => {
  const ecu = fakeEcu(new Hc05());
  await assert.rejects(cfg(ecu).configure({ type: 'HC-05', baud: 9600 }, { name: 'a b', pin: '1234' }), /nome/);
  await assert.rejects(cfg(ecu).configure({ type: 'HC-05', baud: 9600 }, { name: 'ab', pin: '12' }), /PIN/);
  assert.equal(ecu.sent.length, 0);
});

// ---------------------------------------------------------- findFrame / scan
const wrap = (payload) => new SpeeduinoManager()._wrapRequest(payload);
const cat = (...arrs) => Uint8Array.from(arrs.flatMap((a) => [...a]));

test('findFrame acha o quadro depois de lixo e ignora CRC errado', () => {
  const frame = wrap(new Uint8Array([0, 0, 0x4f, 0x4b]));
  const junk = new TextEncoder().encode('AT+NAME=x\r\n\x00\xff');
  const got = findFrame(cat(junk, frame));
  assert.deepEqual([...got.payload], [0, 0, 0x4f, 0x4b]);
  assert.equal(got.end, junk.length + frame.length);
  const bad = frame.slice(); bad[bad.length - 1] ^= 1;
  assert.equal(findFrame(cat(junk, bad)), null);
  assert.equal(findFrame(frame.slice(0, -1)), null); // incompleto
});

test('sendCommandScan espera o quadro chegar aos pedaços', async () => {
  const m = new SpeeduinoManager();
  const frame = wrap(new Uint8Array([0, 0, 0x4f, 0x4b]));
  let buf = new Uint8Array(0);
  const chunks = [new Uint8Array([0x41, 0x54, 0xfe]), frame.slice(0, 3), frame.slice(3)];
  m.session = {
    written: null,
    clearBytes() { buf = new Uint8Array(0); },
    async write(d) { this.written = d; },
    byteLength: () => buf.length,
    peekBytes: (n) => buf.slice(0, n),
    takeBytes(n) { const o = buf.slice(0, n); buf = buf.slice(n); return o; },
    async waitForBytes() { await new Promise((r) => setTimeout(r, 1)); if (chunks.length) buf = cat(buf, chunks.shift()); },
  };
  const got = await m.sendCommandScan(new Uint8Array([0x59]), 1000);
  assert.deepEqual([...got], [0, 0, 0x4f, 0x4b]);
  assert.deepEqual([...m.session.written], [...wrap(new Uint8Array([0x59]))]);
});

test('sendCommandScan devolve null no tempo esgotado', async () => {
  const m = new SpeeduinoManager();
  m.session = {
    clearBytes() {}, async write() {}, byteLength: () => 0, peekBytes: () => new Uint8Array(0),
    takeBytes: () => new Uint8Array(0), async waitForBytes(_, t) { await new Promise((r) => setTimeout(r, t)); },
  };
  assert.equal(await m.sendCommandScan(new Uint8Array([0x59]), 30), null);
});
