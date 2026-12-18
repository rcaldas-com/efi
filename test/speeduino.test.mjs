// Consumo instantâneo e leitura da IAC a partir do bloco ao vivo.
// Rodar: node --test  (Node 22+, sem dependências)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuelFlowLph, SpeeduinoManager } from '../src/js/speeduino.js';

// Omega 2.2: 4 bicos de 200 cc/min, injOpen 0,5 ms, 2 pulsos por ciclo.
const omega = { injFlowCcMin: 200, injOpenRaw: 5, nInjectors: 4, twoStroke: false };

test('consumo: cruzeiro 2500 rpm, PW 5 ms → 9 L/h', () => {
  // tempo útil 4,5 ms; 2 × 1250 pulsos/min por bico; 4 bicos × 200 cc/min
  // × 4,5/60000 min × 2500 = 150 cc/min = 9 L/h
  const lph = fuelFlowLph({ rpm: 2500, pw1Ms: 5, nSquirts: 2, batCorrectionPct: 100 }, omega);
  assert.ok(Math.abs(lph - 9) < 1e-9, `deu ${lph}`);
});

test('consumo: tempo morto corrigido pela tensão (batCorrection)', () => {
  // bateria baixa: abertura 0,5 × 1,5 = 0,75 ms → útil 4,25 ms
  const lph = fuelFlowLph({ rpm: 2500, pw1Ms: 5, nSquirts: 2, batCorrectionPct: 150 }, omega);
  assert.ok(Math.abs(lph - 9 * 4.25 / 4.5) < 1e-9);
});

test('consumo: corte (PW 0 ou menor que a abertura) = 0; motor parado = 0', () => {
  assert.equal(fuelFlowLph({ rpm: 2500, pw1Ms: 0, nSquirts: 2, batCorrectionPct: 100 }, omega), 0);
  assert.equal(fuelFlowLph({ rpm: 2500, pw1Ms: 0.3, nSquirts: 2, batCorrectionPct: 100 }, omega), 0);
  assert.equal(fuelFlowLph({ rpm: 0, pw1Ms: 0, nSquirts: 2, batCorrectionPct: 100 }, omega), 0);
});

test('consumo: sem vazão do bico ou sem config da tune = null', () => {
  const d = { rpm: 2500, pw1Ms: 5, nSquirts: 2, batCorrectionPct: 100 };
  assert.equal(fuelFlowLph(d, { ...omega, injFlowCcMin: null }), null);
  assert.equal(fuelFlowLph(d, { ...omega, nInjectors: null }), null);
  assert.equal(fuelFlowLph({ ...d, nSquirts: 0 }, omega), null);
});

function block(set) {
  // resposta = SERIAL_RC_OK + 130 bytes do bloco
  const b = new Uint8Array(131);
  for (const [off, v] of Object.entries(set)) b[Number(off) + 1] = v;
  return b;
}

test('IAC por passo com curso > 255: idleLoad vem dividido por 2', () => {
  const m = new SpeeduinoManager();
  m.iacAlgorithm = 7; // Stepper Closed+Open loop
  m.iacMaxSteps = 285;
  const d = {};
  m._parseBlock(block({ 38: 40 }), d);
  assert.equal(d.idleLoad, 80);
  m.iacMaxSteps = 255;
  m._parseBlock(block({ 38: 40 }), d);
  assert.equal(d.idleLoad, 40);
  m.iacAlgorithm = 3; // PWM: é % direto, nunca ×2
  m.iacMaxSteps = 285;
  m._parseBlock(block({ 38: 40 }), d);
  assert.equal(d.idleLoad, 40);
});

test('bloco: nSquirts, batCorrection, ventoinha e consumo calculado', () => {
  const m = new SpeeduinoManager();
  Object.assign(m, omega);
  const d = {};
  // rpm 2500 (14-15), PW1 5000 µs (76-77), batCorrection 100 (8),
  // status3 com nSquirts = 2 nos bits 5-7 (84), status4 bit 3 = ventoinha (110)
  m._parseBlock(block({ 14: 2500 & 0xff, 15: 2500 >> 8, 76: 5000 & 0xff, 77: 5000 >> 8, 8: 100, 84: 2 << 5, 110: 1 << 3 }), d);
  assert.equal(d.nSquirts, 2);
  assert.equal(d.fanOn, 1);
  assert.ok(Math.abs(d.fuelLph - 9) < 1e-9);
});
