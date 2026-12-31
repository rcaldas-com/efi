// Códigos de falha: decodificação das respostas do ELM327 (CAN e protocolos
// antigos), leitura e apagamento com as travas.
// Rodar: node --test  (Node 22+, sem dependências)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dtcCode, parseDtcs, parseMonitorStatus, isCanProtocol, describeDtc, isMakerCode, dtcItems, dtcText } from '../src/js/dtc.js';
import { Elm327Manager } from '../src/js/elm327.js';

test('dois bytes → código, nas quatro letras', () => {
  assert.equal(dtcCode('0121'), 'P0121');
  assert.equal(dtcCode('1341'), 'P1341');
  assert.equal(dtcCode('4035'), 'C0035');
  assert.equal(dtcCode('9234'), 'B1234');
  assert.equal(dtcCode('C100'), 'U0100');
  assert.equal(dtcCode('2AF1'), 'P2AF1');
});

test('ISO/KWP: pares sem contagem, 0000 completa a linha, várias linhas', () => {
  assert.deepEqual(parseDtcs('43012113410000\r\r>', '03', false), { state: 'ok', codes: ['P0121', 'P1341'] });
  assert.deepEqual(parseDtcs('43000000000000\r\r>', '03', false), { state: 'ok', codes: [] });
  assert.deepEqual(parseDtcs('43012113410327\r43030000000000\r\r>', '03', false).codes, ['P0121', 'P1341', 'P0327', 'P0300']);
  assert.deepEqual(parseDtcs('BUS INIT: ...OK\r43 01 21 13 41 00 00\r\r>', '03').codes, ['P0121', 'P1341']);
});

test('CAN: contagem na frente, uma ou mais ECUs, preenchimento ignorado', () => {
  assert.deepEqual(parseDtcs('43020121 1341\r\r>', '03', true), { state: 'ok', codes: ['P0121', 'P1341'] });
  assert.deepEqual(parseDtcs('4300\r4300\r\r>', '03', true), { state: 'ok', codes: [] });
  assert.deepEqual(parseDtcs('43010121\r43010700\r\r>', '03').codes, ['P0121', 'P0700']);
  assert.deepEqual(parseDtcs('43010121AAAAAA\r\r>', '03', true).codes, ['P0121']);
  assert.equal(parseDtcs('43020121\r\r>', '03', true).state, 'error', 'faltou um código');
});

test('CAN em pedaços: 4 códigos, e duas ECUs intercaladas', () => {
  const um = '00A\r0:430401210327\r1:03000171000000\r\r>';
  assert.deepEqual(parseDtcs(um, '03', true), { state: 'ok', codes: ['P0121', 'P0327', 'P0300', 'P0171'] });
  const duas = '00A\r00A\r0:430401210327\r0:430407000705\r1:03000171000000\r1:07150720000000\r\r>';
  assert.deepEqual(parseDtcs(duas, '03', true).codes.sort(),
    ['P0121', 'P0171', 'P0300', 'P0327', 'P0700', 'P0705', 'P0715', 'P0720']);
  assert.equal(parseDtcs('00A\r0:430401210327\r\r>', '03', true).state, 'error', 'faltou pedaço');
});

test('sem dado, erro e resposta cortada não viram "nenhum código"', () => {
  assert.equal(parseDtcs('NO DATA\r\r>', '07').state, 'none');
  for (const r of ['?\r\r>', 'BUS ERROR\r\r>', 'STOPPED\r\r>', '7F0A11\r\r>', '', '43012113410000\r', '43012113410000\r<RX ERROR\r\r>']) {
    assert.equal(parseDtcs(r, '03', false).state, 'error', JSON.stringify(r));
  }
});

test('0101: luz e contagem; protocolo CAN ou não', () => {
  assert.deepEqual(parseMonitorStatus('410182076504'), { mil: true, count: 2 });
  assert.deepEqual(parseMonitorStatus('410100076504410181000000'), { mil: true, count: 1 });
  assert.equal(parseMonitorStatus('NODATA'), null);
  assert.deepEqual(['A6', '6', 'A3', '5', null, 'AA'].map(isCanProtocol), [true, true, false, false, null, null]);
});

test('descrições: norma, famílias geradas e código da marca', () => {
  assert.match(describeDtc('P0121'), /TPS/);
  assert.match(describeDtc('P0327'), /detonação 1: sinal baixo/);
  assert.match(describeDtc('P0135'), /antes.*banco 1.*aquecedor/);
  assert.match(describeDtc('P0141'), /depois.*banco 1.*aquecedor/);
  assert.match(describeDtc('P0304'), /cilindro 4/);
  assert.match(describeDtc('P0265'), /cilindro 2: sinal alto/);
  assert.match(describeDtc('P1341'), /Peugeot\/Citroën/);
  assert.match(describeDtc('P1999'), /marca/);
  assert.equal(describeDtc('P0999'), 'Sem descrição no app');
  assert.deepEqual(['P0121', 'P1341', 'P2135', 'P3000', 'P3400', 'U0100', 'U1100', 'C0035'].map(isMakerCode),
    [false, true, false, true, false, false, true, false]);
});

/** Adaptador falso com o C3 do amigo (KWP); answers troca respostas. */
function fakeElm(answers = {}) {
  const elm = new Elm327Manager();
  const resp = {
    '0101': '410182076504\r\r>', '03': '43012113410000\r\r>', '07': '47032700000000\r\r>', '0A': 'NO DATA\r\r>',
    '010C': '410C0000\r\r>', '04': '44\r\r>', ...answers,
  };
  const s = { cmds: [], last: '' };
  s.isOpen = () => true;
  s.write = async (x) => { s.last = x.trim(); s.cmds.push(s.last); };
  s.readUntil = async () => {
    const a = resp[s.last];
    if (typeof a === 'function') return a(s);
    return (Array.isArray(a) ? (a.length > 1 ? a.shift() : a[0]) : a) ?? 'OK\r\r>';
  };
  elm.session = s;
  elm.connected = true;
  elm.protocol = 'A5';
  elm._sleep = async () => {};
  return elm;
}

test('leitura: os três tipos, e o ELM327 volta ao tempo do painel', async () => {
  const elm = fakeElm();
  const r = await elm.readDtcs();
  assert.equal(r.mil, true);
  assert.deepEqual(r.confirmed, ['P0121', 'P1341']);
  assert.deepEqual(r.pending, ['P0327']);
  assert.equal(r.permanent, null);
  assert.deepEqual(r.failed, []);
  assert.deepEqual(elm.session.cmds, ['ATAT1', 'ATST64', '0101', '03', '07', '0A', 'ATAT2', 'ATST0A']);
  assert.match(dtcText(r), /P0327 \(pendente\)/);
  assert.deepEqual(dtcItems({ ...r, pending: ['P0121'] })[0].kinds, ['confirmado', 'pendente']);
});

test('leitura: ECU calada é erro; 03 sem resposta com contagem > 0 fica como falha', async () => {
  const off = fakeElm({ '0101': 'UNABLE TO CONNECT\r\r>' });
  await assert.rejects(off.readDtcs(), /ligue a ignição/);
  assert.deepEqual(off.session.cmds.slice(-2), ['ATAT2', 'ATST0A']);
  const r = await fakeElm({ '03': 'NO DATA\r\r>', '0A': '7F0A11\r\r>' }).readDtcs();
  assert.deepEqual(r.failed, ['confirmed']);
  assert.equal(r.permanent, null);
});

test('zerar: guarda antes, apaga, relê', async () => {
  const elm = fakeElm({
    '0101': ['410182076504\r\r>', '410100076504\r\r>'],
    '03': ['43012113410000\r\r>', '43000000000000\r\r>'],
    '07': ['47032700000000\r\r>', '47000000000000\r\r>'],
  });
  let saved = null;
  const { before, after } = await elm.clearDtcs((r) => { assert.ok(!elm.session.cmds.includes('04')); saved = r; });
  assert.equal(saved, before);
  assert.deepEqual(before.confirmed, ['P0121', 'P1341']);
  assert.deepEqual(after.confirmed, []);
  assert.equal(after.mil, false);
  assert.equal(elm.session.cmds.filter((c) => c === '04').length, 1);
});

test('zerar: nunca manda o 04 com motor ligado, rotação desconhecida, lista incompleta ou sem guardar', async () => {
  const nada = () => {};
  for (const [answers, save, erro] of [
    [{ '010C': '410C0C80\r\r>' }, nada, /desligue o motor/],
    [{ '010C': 'NO DATA\r\r>' }, nada, /motor está parado/],
    [{ '03': 'BUS ERROR\r\r>' }, nada, /lista inteira/],
    [{}, () => { throw new Error('cheio'); }, /cheio/],
  ]) {
    const elm = fakeElm(answers);
    await assert.rejects(elm.clearDtcs(save), erro);
    assert.ok(!elm.session.cmds.includes('04'), String(erro));
    assert.deepEqual(elm.session.cmds.slice(-2), ['ATAT2', 'ATST0A']);
  }
});

test('zerar: conexão que caiu e voltou no meio não recebe o 04; recusa da ECU é erro', async () => {
  const elm = fakeElm({ '010C': () => { elm.epoch++; return '410C0000\r\r>'; } });
  await assert.rejects(elm.clearDtcs(() => {}), /conexão.*caiu/);
  assert.ok(!elm.session.cmds.includes('04'));
  assert.notEqual(elm.session.cmds.at(-1), 'ATST0A', 'não mexe na conexão nova');
  await assert.rejects(fakeElm({ '04': '7F0422\r\r>' }).clearDtcs(() => {}), /recusou/);
  await assert.rejects(fakeElm({ '04': 'NO DATA\r\r>' }).clearDtcs(() => {}), /não confirmou/);
});
