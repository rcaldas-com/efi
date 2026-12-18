// Consumo médio (acumulado desde o abastecimento) e calibração.
// Rodar: node --test  (Node 22+, sem dependências)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FuelTrip, calibratedFactor } from '../src/js/fuelTrip.js';

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

test('1 h a 90 km/h gastando 9 L/h = 90 km, 9 L, 10 km/l', () => {
  const trip = new FuelTrip('t', memStorage());
  for (let t = 0; t <= 3600_000; t += 100) trip.add(9, 90, t);
  assert.ok(Math.abs(trip.km - 90) < 1e-6);
  assert.ok(Math.abs(trip.liters - 9) < 1e-6);
  assert.ok(Math.abs(trip.avgKml - 10) < 1e-6);
});

test('intervalo > 1 s (desconectado/aba atrás) não soma', () => {
  const trip = new FuelTrip('t', memStorage());
  trip.add(9, 90, 0);
  trip.add(9, 90, 500);
  trip.add(9, 90, 60_000); // buraco de 59,5 s
  trip.add(9, 90, 60_500);
  assert.ok(Math.abs(trip.liters - (9 * 1000) / 3.6e6) < 1e-12);
  trip.add(null, 90, 61_000); // leitura sem consumo quebra a sequência
  trip.add(9, 90, 61_500);
  assert.ok(Math.abs(trip.liters - (9 * 1000) / 3.6e6) < 1e-12);
});

test('persiste e volta; zerar recomeça', () => {
  const st = memStorage();
  const a = new FuelTrip('t', st);
  for (let t = 0; t <= 10_000; t += 100) a.add(9, 90, t);
  a.save();
  const b = new FuelTrip('t', st);
  assert.ok(Math.abs(b.km - a.km) < 1e-12 && Math.abs(b.liters - a.liters) < 1e-12);
  b.reset(123);
  assert.equal(b.km, 0);
  assert.equal(new FuelTrip('t', st).since, 123);
});

test('calibração: app somou 30 L, couberam 33 L → correção ×1,1', () => {
  assert.ok(Math.abs(calibratedFactor(1, 33, 30) - 1.1) < 1e-12);
  assert.ok(Math.abs(calibratedFactor(1.1, 33, 33) - 1.1) < 1e-12);
  assert.equal(calibratedFactor(1, 0, 30), null);
  assert.equal(calibratedFactor(1, 33, 0), null);
  const trip = new FuelTrip('t', memStorage());
  trip.liters = 30;
  trip.scaleLiters(1.1);
  assert.ok(Math.abs(trip.liters - 33) < 1e-12);
});

test('calibração da distância: app contou 104,4 km, hodômetro 100 → 95,8%', () => {
  const f = calibratedFactor(1, 100, 104.4);
  assert.ok(Math.abs(f - 100 / 104.4) < 1e-12);
  const trip = new FuelTrip('t', memStorage());
  trip.km = 104.4;
  trip.liters = 10;
  trip.scaleKm(f);
  assert.ok(Math.abs(trip.km - 100) < 1e-9);
  assert.ok(Math.abs(trip.avgKml - 10) < 1e-9);
});
