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

function rowFor(data) {
  const logger = new MslLogger();
  const lines = [];
  logger._deviceSink = { write: (l) => lines.push(l) };
  logger._startTime = Date.now();
  logger._recording = true;
  logger.updateSpeeduino(data);
  logger._writeRow();
  return lines[0].replace(/\n$/, '').split('\t');
}

test('as colunas novas saem do bloco com as escalas do .ini', async () => {
  const m = new SpeeduinoManager();
  const data = { timestamp: Date.now() };
  m._parseBlock(block(), data);
  assert.equal(data.syncLossCount, 7);
  assert.equal(data.egoCorrPct, 97);
  assert.equal(data.airCorrPct, 102);
  assert.equal(data.warmupPct, 115);
  assert.equal(data.advanceDeg, -10);

  // header: monta como o start() faz, sem diálogo nem OPFS
  const header = [];
  const logger = new MslLogger();
  const orig = MslLogger.savesToChosenFile;
  MslLogger.savesToChosenFile = () => false;
  const { DeviceSink } = await import('../src/js/mslLogger.js');
  const create = DeviceSink.create;
  DeviceSink.create = async () => ({ write: (t) => header.push(t), mode: 'memory' });
  try {
    await logger.start();
    clearInterval(logger._timer);
  } finally {
    MslLogger.savesToChosenFile = orig;
    DeviceSink.create = create;
  }
  const lines = header.join('').split('\n');
  const names = lines[3].split('\t');
  const units = lines[4].split('\t');
  assert.equal(names.length, units.length);

  const row = rowFor(data);
  assert.equal(row.length, names.length);
  const col = (n) => row[names.indexOf(n)];
  // as que já existiam continuam no lugar
  assert.equal(names[0], 'Time');
  assert.equal(names[20], 'IAC value');
  assert.deepEqual(names.slice(21), ['Gair', 'Gwarm', 'Gego', 'PW', 'Battery V', 'Sync Loss #', 'Advance _Current']);
  assert.deepEqual(units.slice(21), ['%', '%', '%', 'ms', 'V', '', 'deg']);
  assert.equal(col('Gair'), '102');
  assert.equal(col('Gwarm'), '115');
  assert.equal(col('Gego'), '97');
  assert.equal(col('PW'), '2.656');
  assert.equal(col('Battery V'), '12.8');
  assert.equal(col('Sync Loss #'), '7');
  assert.equal(col('Advance _Current'), '-10');
  assert.equal(col('RPM'), '3000');
});
