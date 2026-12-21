// Hodômetro do car app: contador por vínculo, total que só cresce,
// confirmação do servidor nunca faz somar duas vezes.
// Rodar: node --test  (Node 22+, sem dependências)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Odometer } from '../src/js/odometer.js';
import { FuelTrip } from '../src/js/fuelTrip.js';

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

const rodar = (odo, kmh, ms, t0 = 0) => {
  for (let t = t0; t <= t0 + ms; t += 100) odo.add(kmh, t);
  return t0 + ms;
};

test('sem vínculo não conta nada', () => {
  const odo = new Odometer('o', memStorage());
  rodar(odo, 100, 60_000);
  assert.equal(odo.km, 0);
  assert.equal(odo.pendente, 0);
});

test('vinculado: 30 min a 60 km/h = 30 km pendentes; fração fica', () => {
  const odo = new Odometer('o', memStorage());
  odo.vincular('car1', 'Omega', 150000);
  assert.match(odo.vinculo, /^[A-Za-z0-9_-]{16}$/);
  rodar(odo, 60, 30 * 60_000 + 30_000); // 30,5 km
  assert.ok(Math.abs(odo.km - 30.5) < 1e-6);
  assert.equal(odo.pendente, 30);
  assert.deepEqual(odo.pacote(), { vinculo: odo.vinculo, total: 30.5 });
});

test('confirmação: pendente zera, reenviar o mesmo total não muda nada', () => {
  const odo = new Odometer('o', memStorage());
  odo.vincular('car1', 'Omega');
  rodar(odo, 60, 10 * 60_000);
  odo.confirmar({ km: 150010, enviado: 10 });
  assert.equal(odo.pendente, 0);
  assert.equal(odo.kmCar, 150010);
  odo.confirmar({ km: 150010, enviado: 10 }); // resposta repetida
  assert.equal(odo.enviado, 10);
  odo.confirmar({ km: 150010, enviado: 7 });  // resposta velha fora de ordem
  assert.equal(odo.enviado, 10);
});

test('servidor já tem mais que o aparelho: segue de lá, sem somar de novo', () => {
  const odo = new Odometer('o', memStorage());
  odo.vincular('car1', 'Omega');
  rodar(odo, 60, 5 * 60_000); // 5 km aqui
  odo.confirmar({ km: 150020, enviado: 20 }); // lá: 20 (localStorage voltou atrás)
  assert.equal(odo.km, 20);
  assert.equal(odo.pendente, 0);
});

test('persiste no storage e volta igual (fechar o app)', () => {
  const st = memStorage();
  const a = new Odometer('o', st);
  a.vincular('car1', 'Omega', 100);
  rodar(a, 90, 20 * 60_000);
  a.confirmar({ km: 129, enviado: 29 });
  a.save();
  const b = new Odometer('o', st);
  assert.equal(b.carId, 'car1');
  assert.equal(b.vinculo, a.vinculo);
  assert.ok(Math.abs(b.km - a.km) < 1e-9);
  assert.equal(b.enviado, 29);
  assert.equal(b.kmCar, 129);
});

test('vincular de novo gera vínculo novo e começa do zero', () => {
  const odo = new Odometer('o', memStorage());
  odo.vincular('car1', 'Omega');
  const v1 = odo.vinculo;
  rodar(odo, 60, 60_000);
  odo.vincular('car2', 'Vectra');
  assert.notEqual(odo.vinculo, v1);
  assert.equal(odo.km, 0);
  assert.equal(odo.enviado, 0);
  odo.desvincular();
  assert.equal(odo.vinculado, false);
});

test('independente do consumo: zerar o FuelTrip não mexe no hodômetro', () => {
  const st = memStorage();
  const odo = new Odometer('o', st);
  const trip = new FuelTrip('t', st);
  odo.vincular('car1', 'Omega');
  for (let t = 0; t <= 600_000; t += 100) { trip.add(6, 60, t); odo.add(60, t); }
  trip.reset();
  trip.scaleKm(1.05);
  assert.equal(trip.km, 0);
  assert.ok(Math.abs(odo.km - 10) < 1e-6);
});

test('buraco > 1 s e velocidade nula não somam', () => {
  const odo = new Odometer('o', memStorage());
  odo.vincular('car1', 'Omega');
  odo.add(90, 0);
  odo.add(90, 500);
  odo.add(90, 60_000);
  odo.add(null, 60_500);
  odo.add(90, 61_000);
  assert.ok(Math.abs(odo.km - (90 * 500) / 3.6e6) < 1e-12);
});
