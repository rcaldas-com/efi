// OBD2 genérico: PIDs suportados, escolha da sonda, agendador e log só com
// OBD2 (carro com a injeção original, ex. Citroën C3 com sonda comum).
// Rodar: node --test  (Node 22+, sem dependências)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSupported, pidBytes, pickO2Sensors, OBD_PIDS, Elm327Manager } from '../src/js/elm327.js';
import { ObdPoller } from '../src/js/obdPoller.js';
import { MslLogger } from '../src/js/mslLogger.js';

test('bitmap de suportados, inclusive com duas ECUs respondendo', () => {
  // BE1FA813: 01 03 04 05 06 07 0C 0D 0E 0F 10 11 13 15 1C 1F 20
  const s = parseSupported('4100BE1FA813', 0x00);
  assert.deepEqual([...s].sort((a, b) => a - b),
    [0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0C, 0x0D, 0x0E, 0x0F, 0x10, 0x11, 0x13, 0x15, 0x1C, 0x1F, 0x20]);
  const duas = parseSupported('4100BE1FA8134100000000011', 0x00);
  assert.ok(duas.has(0x0C) && duas.has(0x20));
  assert.equal(parseSupported(null, 0).size, 0);
  assert.equal(parseSupported('NODATA', 0).size, 0);
});

test('bytes do PID e fórmulas padrão', () => {
  assert.deepEqual(pidBytes('410C1AF8', 0x0C, 2), [0x1A, 0xF8]);
  assert.equal(pidBytes('410C1A', 0x0C, 2), null);
  const f = (pid, ...b) => OBD_PIDS.find((d) => d.pid === pid).f(...b);
  assert.equal(f(0x0C, 0x1A, 0xF8), 1726);
  assert.equal(f(0x05, 107), 67);
  assert.equal(f(0x0E, 148), 10);
  assert.equal(f(0x06, 128), 0);
  assert.ok(Math.abs(f(0x06, 140) - 9.375) < 1e-9);
  assert.ok(Math.abs(f(0x11, 255) - 100) < 1e-9);
});

test('sonda: wideband por corrente > por tensão > comum; banco 2 pelo mapa', () => {
  assert.deepEqual(pickO2Sensors(null), [{ pid: 0x34, kind: 'current' }, { pid: 0x38, kind: 'current' }]);
  // C3: só sonda comum, banco 1 (0x14 antes, 0x15 depois do catalisador)
  assert.deepEqual(pickO2Sensors(new Set([0x13, 0x14, 0x15])), [{ pid: 0x14, kind: 'narrow' }, null]);
  assert.deepEqual(pickO2Sensors(new Set([0x13, 0x24, 0x28])), [{ pid: 0x24, kind: 'ratio' }, { pid: 0x28, kind: 'ratio' }]);
  assert.deepEqual(pickO2Sensors(new Set([0x1D, 0x14, 0x16])), [{ pid: 0x14, kind: 'narrow' }, { pid: 0x16, kind: 'narrow' }]);
});

/** ELM327 falso: responde pelos valores dados, NO DATA no resto. */
function fakeElm(supported, answers) {
  const elm = new Elm327Manager();
  elm.supported = supported;
  elm.o2 = pickO2Sensors(supported);
  elm.connected = true;
  elm.queries = [];
  elm.queryPid = async (cmd) => { elm.queries.push(cmd); return answers[cmd] ?? null; };
  elm.readBatteryVoltage = async () => { elm.queries.push('ATRV'); return 14.1; };
  return elm;
}

const C3 = new Set([0x04, 0x05, 0x06, 0x07, 0x0C, 0x0D, 0x0E, 0x0F, 0x11, 0x13, 0x14, 0x15]);
const C3_ANSWERS = {
  '010C': '410C2014', '010D': '410D47', '0105': '41056B', '010F': '410F54', '0111': '41113A',
  '010E': '410E94', '0104': '410460', '0106': '41068C', '0107': '410779', '0114': '411490FF',
};

test('C3: sonda comum entra no rodízio sem prioridade, junto com os outros PIDs', async () => {
  const elm = fakeElm(C3, C3_ANSWERS);
  const p = new ObdPoller(elm);
  assert.equal(p.o2Kind, 'narrow');
  assert.ok(!p.items.some((d) => d.key === 'mapKpa'), 'sem MAP no C3');
  let t = 0;
  for (let i = 0; i < 40; i++) { await p.cycle(() => t); t += 100; }
  const s = p.snapshot(t);
  assert.equal(s.rpm, 2053);
  assert.equal(s.vssKmh, 71);
  assert.equal(s.coolantC, 67);
  assert.equal(s.iatC, 44);
  assert.equal(s.advanceDeg, 10);
  assert.ok(Math.abs(s.o2V - 0.72) < 1e-9);
  assert.equal(s.lambda ?? null, null);
  assert.equal(s.batteryV, 14.1);
  // sonda comum no rodízio: menos que a rotação, mais que a temperatura
  const n = (c) => elm.queries.filter((q) => q === c).length;
  assert.ok(n('0114') < n('010C'), `sonda ${n('0114')} × rpm ${n('010C')}`);
  assert.ok(n('0114') > n('0105'), `sonda ${n('0114')} × água ${n('0105')}`);
  assert.ok(n('010C') > 3 * n('0105'), `rpm ${n('010C')} × água ${n('0105')}`);
  assert.deepEqual([...p.keys()].sort(), ['advanceDeg', 'batteryV', 'coolantC', 'iatC', 'loadPct', 'ltftPct', 'o2V', 'rpm', 'stftPct', 'tpsPct', 'vssKmh']);
});

test('C3 no Bluetooth (~230 ms por pedido): valor não some entre uma leitura e outra', async () => {
  // log de 26/12: cada PID voltava a cada 2–6 s e sumia depois de 1,5 s
  const elm = fakeElm(C3, C3_ANSWERS);
  let t = 0;
  const q = elm.queryPid;
  elm.queryPid = async (cmd) => { t += 230; return q(cmd); };
  elm.readBatteryVoltage = async () => { t += 230; return 14.1; };
  const p = new ObdPoller(elm);
  const buracos = {};
  for (let i = 0; i < 200; i++) {
    await p.cycle(() => t);
    if (i < 40) continue; // aquecimento: todo PID já lido ao menos 2×
    const s = p.snapshot(t);
    for (const k of ['rpm', 'vssKmh', 'coolantC', 'iatC', 'tpsPct', 'ltftPct', 'batteryV', 'o2V']) {
      if (s[k] == null) buracos[k] = (buracos[k] ?? 0) + 1;
    }
  }
  assert.deepEqual(buracos, {});
  // sonda comum sem prioridade: a rotação volta a cada ~1,3 s (era ~2 s
  // com a sonda em toda volta)
  const rpm = elm.queries.filter((q) => q === '010C').length;
  const o2 = elm.queries.filter((q) => q === '0114').length;
  assert.ok(t / rpm < 1500, `rotação a cada ${Math.round(t / rpm)} ms`);
  assert.ok(o2 < rpm, `sonda ${o2} × rotação ${rpm}`);
  // e o link que parou ainda limpa: 20 s sem leitura, tudo some
  const s = p.snapshot(t + 20000);
  assert.equal(s.rpm, null);
  assert.equal(s.coolantC, null);
});

test('wideband (Omega 3.6) continua em toda volta, fora do rodízio', async () => {
  const sup = new Set([0x0C, 0x05, 0x34, 0x38]);
  const elm = fakeElm(sup, { '010C': '410C1F40', '0105': '41056B', '0134': '41348000FF80', '0138': '41388000FF80' });
  const p = new ObdPoller(elm);
  assert.equal(p.o2Kind, 'current');
  assert.ok(!p.items.some((d) => d.sensor), 'wideband não entra no rodízio');
  let t = 0;
  for (let i = 0; i < 30; i++) { await p.cycle(() => t); t += 100; }
  const n = (c) => elm.queries.filter((q) => q === c).length;
  assert.equal(n('0134'), 30);
  assert.equal(n('0138'), 30);
  const s = p.snapshot(t);
  assert.ok(s.lambda != null && s.lambda2 != null);
  assert.equal(s.o2V ?? null, null);
  assert.ok(p.keys().has('lambda') && p.keys().has('lambda2'));
});

test('sinais escolhidos: só eles são lidos; available() lista o que o carro tem', async () => {
  const elm = fakeElm(C3, C3_ANSWERS);
  const p = new ObdPoller(elm);
  const disp = p.available().map((x) => x.key);
  assert.deepEqual(disp, ['o2', 'rpm', 'tpsPct', 'vssKmh', 'advanceDeg', 'loadPct', 'stftPct', 'coolantC', 'iatC', 'ltftPct', 'batteryV']);
  assert.ok(p.available().every((x) => x.nome), 'todo sinal tem nome');
  p.reset(new Set(['rpm', 'vssKmh', 'coolantC', 'iatC', 'o2', 'batteryV']));
  let t = 0;
  elm.queries.length = 0;
  for (let i = 0; i < 40; i++) { await p.cycle(() => t); t += 100; }
  const pedidos = new Set(elm.queries);
  assert.deepEqual([...pedidos].sort(), ['0105', '010C', '010D', '010F', '0114', 'ATRV']);
  assert.deepEqual([...p.keys()].sort(), ['batteryV', 'coolantC', 'iatC', 'o2V', 'rpm', 'vssKmh']);
  // sem a sonda: nem lida, nem coluna
  p.reset(new Set(['rpm']));
  assert.equal(p.o2Kind, null);
  assert.deepEqual([...p.keys()], ['rpm']);
});

test('C3 no Bluetooth com os 6 sinais principais: rotação a cada ~0,7 s (era ~1,5 s com 12)', async () => {
  const elm = fakeElm(C3, C3_ANSWERS);
  let t = 0;
  const q = elm.queryPid;
  elm.queryPid = async (cmd) => { t += 250; return q(cmd); };
  elm.readBatteryVoltage = async () => { t += 60; return 14.1; };
  const p = new ObdPoller(elm);
  p.reset(new Set(['rpm', 'vssKmh', 'coolantC', 'iatC', 'o2', 'batteryV']));
  for (let i = 0; i < 150; i++) await p.cycle(() => t);
  const n = (c) => elm.queries.filter((x) => x === c).length;
  assert.ok(t / n('010C') < 800, `rotação a cada ${Math.round(t / n('010C'))} ms`);
  assert.ok(t / n('0105') < 8000, `água a cada ${Math.round(t / n('0105'))} ms`);
});

test('leitura que falha de vez em quando mantém o último valor', async () => {
  const elm = fakeElm(new Set([0x0C]), { '010C': '410C1F40' });
  const p = new ObdPoller(elm);
  p.reset(new Set(['rpm']));
  let t = 0;
  await p.cycle(() => t);
  assert.equal(p.snapshot(t).rpm, 2000);
  const q = elm.queryPid;
  elm.queryPid = async () => null; // 3 falhas seguidas (< MAX_FAILS)
  for (let i = 0; i < 3; i++) { t += 200; await p.cycle(() => t); }
  assert.equal(p.snapshot(t).rpm, 2000);
  elm.queryPid = q;
});

test('resposta única: pedido do modo 01 com o nº de respostas no fim', async () => {
  const elm = fakeElm(new Set([0x0C]), { '010C1': '410C1F40', '010C': '410C0FA0' });
  const def = { pid: 0x0C, key: 'rpm', n: 2, ms: 150, f: (a, b) => Math.floor((256 * a + b) / 4) };
  assert.equal(await elm.readPid(def), 1000);
  elm.oneResponse = true;
  assert.equal(await elm.readPid(def), 2000);
  assert.deepEqual(elm.queries, ['010C', '010C1']);
  assert.ok(elm.msPerRequest != null);
});

test('PID que não responde sai da lista; snapshot descarta o velho', async () => {
  const elm = fakeElm(new Set([0x0C, 0x0B]), { '010C': '410C1F40' });
  const p = new ObdPoller(elm);
  let t = 0;
  for (let i = 0; i < 60; i++) { await p.cycle(() => t); t += 300; }
  assert.ok(!p.items.some((d) => d.key === 'mapKpa'));
  assert.equal(p.snapshot(t).rpm, 2000);
  assert.equal(p.snapshot(t + 5000).rpm, null);
});

test('ignição desligada: nenhum PID sai da lista; valores da ECU somem e voltam', async () => {
  // vídeo do C3 de 29/12: desligou o motor, todo PID falhou 8× e saiu — o
  // painel ficou em "—" até reconectar
  const elm = fakeElm(C3, C3_ANSWERS);
  let t = 0;
  let ecu = false; // conectou com a ignição desligada
  const q = elm.queryPid;
  elm.queryPid = async (cmd) => { t += 100; return ecu ? q(cmd) : null; };
  elm.readBatteryVoltage = async () => { t += 30; return 12.3; };
  const p = new ObdPoller(elm);
  const n = p.items.length;
  for (let i = 0; i < 100; i++) await p.cycle(() => t);
  assert.equal(p.items.length, n, 'ao conectar');
  assert.equal(p.snapshot(t).rpm ?? null, null);
  ecu = true;
  for (let i = 0; i < 30; i++) await p.cycle(() => t);
  assert.equal(p.snapshot(t).rpm, 2053);
  ecu = false; // desligou andando: ~60 s
  for (let i = 0; i < 200; i++) await p.cycle(() => t);
  assert.equal(p.items.length, n, 'desligada no meio');
  let s = p.snapshot(t);
  assert.equal(s.rpm, null);
  assert.equal(s.coolantC, null);
  assert.equal(s.o2V, null);
  assert.equal(s.batteryV, 12.3, 'bateria é do adaptador');
  ecu = true;
  for (let i = 0; i < 30; i++) await p.cycle(() => t);
  s = p.snapshot(t);
  assert.equal(s.rpm, 2053);
  assert.equal(s.coolantC, 67);
});

/** Sessão serial falsa: resposta por comando; registra o tempo limite pedido. */
function fakeSession(answers) {
  const s = { last: '', timeouts: [] };
  s.write = async (x) => { s.last = x.trim(); };
  s.readUntil = async (_, ms) => {
    s.timeouts.push([s.last, ms]);
    const a = answers[s.last];
    return (Array.isArray(a) ? a.shift() : a) ?? 'NO DATA\r\r>';
  };
  return s;
}

test('resposta atrasada: espera o resto em vez de mandar o próximo pedido', async () => {
  const elm = new Elm327Manager();
  // 1ª leitura vence os 400 ms com metade da resposta; o resto chega depois
  elm.session = fakeSession({ '010C': ['410C1F', '40\r\r>'] });
  assert.equal(await elm.readPid(OBD_PIDS[0]), 2000);
  assert.deepEqual(elm.session.timeouts.map(([c]) => c), ['010C', '010C']);
  assert.ok(elm.session.timeouts[1][1] >= 2500, 'cobre o init lento do ISO 9141');
});

test('detecção: o 0100 espera a busca do protocolo; resposta única testada', async () => {
  const elm = new Elm327Manager();
  elm.session = fakeSession({
    '0100': 'SEARCHING...\r410000180000\r\r>', // 0C e 0D
    '01001': '410000180000\r\r>',
    ATDPN: 'A3\r\r>',
  });
  await elm.detect();
  assert.deepEqual(elm.session.timeouts[0], ['0100', 10000]);
  assert.deepEqual([...elm.supported].sort(), [0x0C, 0x0D]);
  assert.equal(elm.oneResponse, true);
  assert.equal(elm.protocol, 'A3');
  // sem resposta (ignição desligada): sem lista, sem resposta única
  const off = new Elm327Manager();
  off.session = fakeSession({ '0100': 'SEARCHING...\rUNABLE TO CONNECT\r\r>' });
  await off.detect();
  assert.equal(off.supported, null);
  assert.equal(off.oneResponse, false);
});

test('log só com OBD2: cabeçalho próprio, sem colunas da Speeduino', async () => {
  const { DeviceSink } = await import('../src/js/mslLogger.js');
  const orig = MslLogger.savesToChosenFile;
  const create = DeviceSink.create;
  const writes = [];
  MslLogger.savesToChosenFile = () => false;
  DeviceSink.create = async (name) => ({ name, write: (x) => writes.push(x), _flush() {}, mode: 'worker' });
  try {
    const elm = fakeElm(C3, C3_ANSWERS);
    const p = new ObdPoller(elm);
    let t = Date.now();
    for (let i = 0; i < 40; i++) { await p.cycle(() => t); t += 100; }
    const logger = new MslLogger();
    logger.setObdKeys(p.keys());
    logger.updateObd(p.snapshot(Date.now()));
    await logger.start();
    clearInterval(logger._timer);
    logger._writeRow();
    const lines = writes.join('').split('\n');
    assert.equal(lines[0], 'OBD2: ELM327');
    const names = lines[3].split('\t');
    const row = lines[5].split('\t');
    assert.deepEqual(names, ['Time', 'RPM', 'TPS', 'CLT', 'IAT', 'Battery V', 'Advance _Current',
      'Wheel Speed (kph)', 'STFT', 'LTFT', 'Engine Load', 'O2 Volts']);
    assert.equal(lines[4].split('\t').length, names.length);
    assert.equal(row.length, names.length);
    const c = (n) => row[names.indexOf(n)];
    assert.equal(c('RPM'), '2053');
    assert.equal(c('Wheel Speed (kph)'), '71');
    assert.equal(c('O2 Volts'), '0.720');
    assert.equal(c('Advance _Current'), '10.0');
    assert.equal(c('STFT'), '9.4');
    assert.equal(logger.state().sd, false);
    assert.deepEqual(new Set(logger.state().obd), p.keys());
  } finally {
    MslLogger.savesToChosenFile = orig;
    DeviceSink.create = create;
  }
});
