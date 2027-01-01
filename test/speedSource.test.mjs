// Velocidade sem VSS: quando o GPS entra, quando sai, e o que vai pro log.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeedSource, GpsSpeed } from '../src/js/speedSource.js';
import { lambdaZone } from '../src/js/lambdaChart.js';
import { lambdaColor } from '../src/js/dashboard.js';

function memoria() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
}
/** n segundos de leituras a 10 Hz. */
function rodar(s, seg, leitura) {
  for (let i = 0; i < seg * 10; i++) { rodar.t += 100; s.update({ configured: true, outraKmh: null, ...leitura, t: rodar.t }); }
}
rodar.t = 1e6;

test('VSS desligado na tune: GPS desde a primeira leitura', () => {
  const s = new SpeedSource(memoria());
  rodar(s, 0.1, { vssKmh: 0, configured: false, rpm: 800 });
  assert.equal(s.querGps, true);
  assert.deepEqual(s.escolher(0, null, { kmh: 62.4, teveLeitura: true }), { kmh: 62.4, fonte: 'gps' });
  assert.deepEqual(s.escolher(0, 60, { kmh: 62.4, teveLeitura: true }), { kmh: 60, fonte: 'obd' });
  assert.deepEqual(s.escolher(0, null, { kmh: null, teveLeitura: false }), { kmh: 0, fonte: 'gps' });
  assert.deepEqual(s.escolher(0, null, { kmh: null, teveLeitura: true }), { kmh: null, fonte: 'gps' });
  assert.deepEqual(s.escolher(0, null, null), { kmh: 0, fonte: 'vss' }); // sem permissão
});

test('sensor bom ou carro em marcha lenta: nunca pede o GPS', () => {
  const s = new SpeedSource(memoria());
  rodar(s, 120, { vssKmh: 0, rpm: 850 });
  rodar(s, 60, { vssKmh: 50, rpm: 2500 });
  rodar(s, 5, { vssKmh: 0, rpm: 2000 });
  assert.equal(s.querGps, false);
  assert.equal(s.escolher(50, null, null).fonte, 'vss');
});

test('VSS mudo com o carro andando: provado pelo GPS, guardado, e volta sozinho', () => {
  const mem = memoria();
  const s = new SpeedSource(mem);
  rodar(s, 11, { vssKmh: 0, rpm: 2500 });
  assert.equal(s.querGps, true);
  assert.equal(s.semSinal, false);
  rodar(s, 4, { vssKmh: 0, rpm: 2500, outraKmh: 40 }); // freada com GPS atrasado não prova
  assert.equal(s.semSinal, false);
  rodar(s, 2, { vssKmh: 0, rpm: 2500, outraKmh: 40 });
  assert.equal(s.semSinal, true);

  const outro = new SpeedSource(mem); // abriu o app de novo
  assert.equal(outro.querGps, true);
  rodar(outro, 0.5, { vssKmh: 30, rpm: 2500 }); // pulso solto
  rodar(outro, 0.1, { vssKmh: 0, rpm: 2500 });
  assert.equal(outro.semSinal, true);
  rodar(outro, 1.5, { vssKmh: 30, rpm: 2500 });
  assert.equal(outro.semSinal, false);
  assert.equal(new SpeedSource(mem).semSinal, false);
});

test('GPS: m/s vira km/h, leitura velha some, permissão negada para', () => {
  let ok, erro, limpo = 0, pedidos = 0;
  const g = new GpsSpeed({ watchPosition: (a, b) => { ok = a; erro = b; pedidos++; return 0; }, clearWatch: () => { limpo++; } });
  g.start(); g.start();
  assert.equal(pedidos, 1);
  assert.equal(g.kmh(), null);
  ok({ coords: { speed: null } });          // notebook: nunca informa
  assert.equal(g.teveLeitura, false);
  ok({ coords: { speed: 20 } });
  assert.equal(g.kmh(), 72);
  ok({ coords: { speed: null } });          // andando e sem velocidade: não vira 0
  assert.equal(g.kmh(), 72);
  assert.equal(g.kmh(Date.now() + 6000), null);
  ok({ coords: { speed: 0.4 } });
  assert.equal(g.kmh(), 0);
  erro({ code: 2 });
  assert.equal(g.ligado, true);
  erro({ code: 1 });
  assert.equal(g.ligado, false);
  assert.equal(limpo, 1);
  g.start();
  assert.equal(pedidos, 1);
});

test('faixas do lambda', () => {
  const faixas = [[0.81, 'extremo'], [0.82, 'rico'], [0.94, 'rico'], [0.95, 'ok'], [1.05, 'ok'], [1.06, 'pobre'], [1.18, 'pobre'], [1.19, 'extremo']];
  for (const [v, z] of faixas) assert.equal(lambdaZone(v), z, String(v));
  assert.equal(lambdaColor(0.9), '#2196F3');
  assert.equal(lambdaColor(null), '#EEEEEE');
});
