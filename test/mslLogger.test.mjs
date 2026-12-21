// Colunas do .msl: nomes, unidades e campos da linha andam juntos, e as
// colunas novas saem do bloco da Speeduino com os offsets do .ini 202501.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MslLogger } from '../src/js/mslLogger.js';
import { SpeeduinoManager } from '../src/js/speeduino.js';

// Resposta do 'r' como chega no _parseBlock: SERIAL_RC_OK + bloco, por isso
// os offsets do .ini vão +1.
function block() {
  const och = new Uint8Array(130);
  const b = { set: (o, v) => { och[o] = v; } };
  b.set(3, 7);            // syncLossCounter
  b.set(9, 128);          // batteryVoltage ×0.1 → 12.8
  b.set(11, 97);          // egoCorrection
  b.set(12, 102);         // airCorrection
  b.set(13, 115);         // warmupEnrich
  b.set(14, 0xb8); b.set(15, 0x0b); // rpm 3000
  b.set(24, 0xf6);        // advance S08 → −10
  b.set(76, 0x60); b.set(77, 0x0a); // pulseWidth 2656 ×0.001 → 2.656
  return Uint8Array.from([0x00, ...och]);
}

/** Logger com o destino do celular trocado por um falso (sem OPFS). */
async function withFakeSink(fn) {
  const { DeviceSink } = await import('../src/js/mslLogger.js');
  const orig = MslLogger.savesToChosenFile;
  const create = DeviceSink.create;
  const writes = [];
  MslLogger.savesToChosenFile = () => false;
  DeviceSink.create = async (name) => ({ name, write: (t) => writes.push(t), _flush() {}, mode: 'worker' });
  try {
    return await fn(writes);
  } finally {
    MslLogger.savesToChosenFile = orig;
    DeviceSink.create = create;
  }
}

async function record(data, { lambda2 = null } = {}) {
  return withFakeSink(async (writes) => {
    const logger = new MslLogger();
    if (lambda2 != null) logger.updateObd2Lambda(0.95, lambda2);
    await logger.start();
    clearInterval(logger._timer);
    logger.updateSpeeduino(data);
    logger._writeRow();
    const lines = writes.join('').split('\n');
    return { logger, names: lines[3].split('\t'), units: lines[4].split('\t'), row: lines[5].split('\t') };
  });
}

function parsed() {
  const data = { timestamp: Date.now() };
  new SpeeduinoManager()._parseBlock(block(), data);
  return data;
}

test('as colunas novas saem do bloco com as escalas do .ini', async () => {
  const data = parsed();
  assert.equal(data.syncLossCount, 7);
  assert.equal(data.egoCorrPct, 97);
  assert.equal(data.airCorrPct, 102);
  assert.equal(data.warmupPct, 115);
  assert.equal(data.advanceDeg, -10);

  const { names, units, row } = await record(data);
  assert.equal(names.length, units.length);
  assert.equal(row.length, names.length);
  const col = (n) => row[names.indexOf(n)];
  assert.equal(names[0], 'Time');
  assert.deepEqual(names.slice(-8), ['IAC value', 'Gair', 'Gwarm', 'Gego', 'PW', 'Battery V', 'Sync Loss #', 'Advance _Current']);
  assert.deepEqual(units.slice(-7), ['%', '%', '%', 'ms', 'V', '', 'deg']);
  assert.equal(col('Gair'), '102');
  assert.equal(col('Gwarm'), '115');
  assert.equal(col('Gego'), '97');
  assert.equal(col('PW'), '2.656');
  assert.equal(col('Battery V'), '12.8');
  assert.equal(col('Sync Loss #'), '7');
  assert.equal(col('Advance _Current'), '-10');
  assert.equal(col('RPM'), '3000');
});

test('Lambda2 só entra com a 2ª sonda lendo no início do log', async () => {
  const sem = await record(parsed());
  assert.ok(!sem.names.includes('Lambda2'));
  const com = await record(parsed(), { lambda2: 0.98 });
  assert.equal(com.names[12], 'Lambda2');
  assert.equal(com.row[12], '0.980');
  assert.equal(com.row.length, com.names.length);
  assert.equal(com.names.length, sem.names.length + 1);
});

test('retomada: mesmo arquivo, sem cabeçalho novo, Time contínuo', async () => {
  await withFakeSink(async (writes) => {
    const logger = new MslLogger();
    const start = Date.now() - 90_000; // começou há 1:30
    await logger.continueFile({ name: '2026-12-20_10.00.00.msl', start, lambda2: false });
    clearInterval(logger._timer);
    assert.ok(logger.isRecording());
    assert.deepEqual(logger.state(), { name: '2026-12-20_10.00.00.msl', start, lambda2: false, pausedMs: 0 });
    logger.updateSpeeduino(parsed());
    logger._writeRow();
    assert.equal(writes.length, 1); // só a linha
    const t = parseFloat(writes[0].split('\t')[0]);
    assert.ok(t >= 90 && t < 92, `Time ${t}`);
  });
});

test('pausar e continuar várias vezes; o contador para na pausa', async () => {
  await withFakeSink(async () => {
    const logger = new MslLogger();
    await logger.start();
    clearInterval(logger._timer);
    const t0 = Date.now();
    const realNow = Date.now;
    let now = t0;
    Date.now = () => now;
    try {
      logger._startTime = t0;
      now = t0 + 10_000;
      logger.pause();
      assert.ok(logger.isPaused());
      now = t0 + 25_000; // 15 s pausado
      assert.equal(logger.elapsedMs(), 10_000);
      logger.resume();
      assert.ok(!logger.isPaused());
      now = t0 + 30_000;
      assert.equal(logger.elapsedMs(), 15_000);
      logger.pause(); // segunda pausa funciona
      assert.ok(logger.isPaused());
      now = t0 + 40_000;
      logger.resume();
      assert.ok(!logger.isPaused());
      assert.equal(logger.elapsedMs(), 15_000);
      // linha gravada usa o Time do início (pausas incluídas)
      logger.updateSpeeduino({ ...parsed(), timestamp: now });
      assert.equal(logger.state().pausedMs, 25_000);
    } finally {
      Date.now = realNow;
    }
  });
});
