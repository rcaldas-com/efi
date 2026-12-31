// Calibração do acelerador: captura e validação das medidas (a gravação na
// ECU está em tuneWriter.test.mjs).
// Rodar: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { avaliar, capturar, escolherTps, mediana, plausivel, volts } from '../src/js/tpsCalib.js';

/** capturar() com relógio falso e uma leitura por vez da lista (repete a última). */
function captura(leituras) {
  let t = 0;
  let i = 0;
  const ler = async () => { t += 20; return leituras[Math.min(i++, leituras.length - 1)]; };
  return capturar(ler, { sleep: async (ms) => { t += ms; }, agora: () => t }).then((v) => ({ v, t, i }));
}
const adc = (...xs) => xs.map((x) => ({ rpm: 0, tpsADC: x }));

test('captura: mediana de ~1 s de leituras, até 3 passos de variação', async () => {
  const r = await captura(adc(30, 31, 30, 33, 30));
  assert.equal(r.v, 30);
  assert.ok(r.t >= 1000 && r.t < 1200, `${r.t} ms`);
  assert.ok(r.i >= 15, `${r.i} leituras`);
  assert.equal(mediana([5, 1, 9]), 5);
  assert.equal(mediana([10, 12, 11, 13]), 12);
});

test('captura recusa: pedal mexendo, motor ligado, ECU muda', async () => {
  await assert.rejects(captura(adc(30, 34, 30)), /variou 4 passos/);
  await assert.rejects(captura([{ rpm: 0, tpsADC: 30 }, { rpm: 850, tpsADC: 30 }]), /motor está ligado/);
  await assert.rejects(captura([{}]), /não respondeu direito/);
  // falha isolada no meio não estraga a captura
  assert.equal((await captura([{ rpm: 0, tpsADC: 40 }, {}, { rpm: 0, tpsADC: 40 }])).v, 40);
});

test('medidas: folga de 1 passo de cada lado, garantindo 0% e 100%', () => {
  assert.deepEqual(avaliar(30, 235), { min: 31, max: 234, avisos: [] });
  assert.deepEqual(avaliar(20, 255), { min: 21, max: 254, avisos: [] });
});

test('medidas que bloqueiam: curso curto e invertido', () => {
  assert.match(avaliar(30, 129).erro, /só 99 passos/);
  assert.equal(avaliar(30, 130).erro, undefined);
  assert.match(avaliar(235, 30).erro, /invertido.*fiação/);
  assert.match(avaliar(30, 20).erro, /invertido/);
  assert.match(avaliar(30, 29).erro, /não foi até o fundo/, 'queda dentro do ruído: pedal parado, não fio trocado');
});

test('fora da faixa do Omega só avisa', () => {
  const r = avaliar(60, 210);
  assert.equal(r.erro, undefined);
  assert.equal(r.avisos.length, 2);
  assert.equal(avaliar(19, 235).avisos.length, 1);
  assert.equal(avaliar(51, 219).avisos.length, 0);
  assert.equal(volts(51), '1,00 V');
});

test('qual calibração fica: ECU, senão a salva, senão a da base', () => {
  assert.equal(plausivel({ min: 30, max: 130 }), true);
  assert.equal(plausivel({ min: 30, max: 129 }), false);
  assert.deepEqual(escolherTps({ min: 30, max: 235 }, { min: 40, max: 220 }, { min: 1, max: 254 }).origem, 'ecu');
  assert.deepEqual(escolherTps({ min: 0, max: 0 }, { min: 40, max: 220 }, null).valor, { min: 40, max: 220 });
  assert.equal(escolherTps({ min: 0, max: 0 }, null, { min: 1, max: 254 }).origem, 'base');
  assert.match(escolherTps({ min: 0, max: 0 }, null, null).texto, /também não traz/);
});
