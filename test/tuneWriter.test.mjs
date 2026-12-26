// Gravação da tune na ECU com uma Speeduino simulada (RAM + EEPROM, burn
// adiado de 1s depois de escrita, bit de burn pendente).
// Rodar: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gravarTune, mesclar, trechosDiferentes, bytesParaB64, b64ParaBytes, BURN_DEFER_MS } from '../src/js/tuneWriter.js';

const SIG = 'speeduino 202501';

class EcuFalsa {
  constructor(tamanhos, { rpm = 0 } = {}) {
    this.agora = 0;
    this.rpm = rpm;
    this.ram = tamanhos.map((t, i) => Uint8Array.from({ length: t }, (_, k) => (k * 7 + i) & 0xff));
    this.eeprom = this.ram.map((p) => p.slice());
    this.adiarAte = 0;
    this.pendente = false;
    this.escritas = [];
    this.burns = [];
    this.estragar = null; // página cuja escrita "não pega"
  }
  _loop() { // o que o loop principal faria
    if (this.pendente && this.agora > this.adiarAte) {
      this.eeprom = this.ram.map((p) => p.slice());
      this.pendente = false;
    }
  }
  async readSignature() { return SIG; }
  async readOutputChannels() { this._loop(); return { rpm: this.rpm, burnPending: this.pendente ? 1 : 0 }; }
  async readPage(n, tam) { assert.equal(tam, this.ram[n - 1].length); return this.ram[n - 1].slice(); }
  async writePage(n, off, bytes) {
    this.escritas.push({ n, off, len: bytes.length });
    if (this.estragar !== n) this.ram[n - 1].set(bytes, off);
    this.adiarAte = this.agora + 1000;
  }
  async burnPage(n) {
    this.burns.push(n);
    if (this.agora > this.adiarAte) this.eeprom[n - 1] = this.ram[n - 1].slice();
    else this.pendente = true;
  }
  sleep = async (ms) => { this.agora += ms; this._loop(); };
}

function tuneDe(ecu, mudar) {
  // base = cópia da RAM com as mudanças; máscara cobre tudo menos o byte 0
  // de cada página (fica como está na ECU)
  const paginas = ecu.ram.map((p, i) => {
    const dados = p.slice();
    const mascara = new Uint8Array(p.length).fill(0xff);
    mascara[0] = 0;
    dados[0] = 0x55;
    for (const [n, off, v] of mudar) if (n === i + 1) dados[off] = v;
    return { n: i + 1, tamanho: p.length, dados: bytesParaB64(dados), mascara: bytesParaB64(mascara) };
  });
  return { assinatura: SIG, paginas };
}

test('mesclar respeita a máscara; trechos juntam diferenças próximas', () => {
  assert.deepEqual([...mesclar(Uint8Array.of(1, 2, 3), Uint8Array.of(9, 9, 9), Uint8Array.of(0, 0xff, 0x0f))], [1, 9, 9 & 0x0f | 3 & 0xf0]);
  const a = new Uint8Array(40);
  const b = a.slice(); b[2] = 1; b[5] = 1; b[30] = 1;
  assert.deepEqual(trechosDiferentes(a, b), [{ inicio: 2, fim: 6 }, { inicio: 30, fim: 31 }]);
  assert.deepEqual(trechosDiferentes(a, a), []);
  assert.deepEqual([...b64ParaBytes(bytesParaB64(Uint8Array.of(0, 255, 7)))], [0, 255, 7]);
});

test('grava só as páginas que mudam, backup antes, burn depois do atraso e conferido', async () => {
  const ecu = new EcuFalsa([128, 288, 288, 128]);
  const original = ecu.ram.map((p) => p.slice());
  const tune = tuneDe(ecu, [[4, 22, 60], [4, 19, 57], [2, 200, 1]]);
  let backup = null;
  const r = await gravarTune(ecu, tune, {
    sleep: ecu.sleep,
    salvarBackup: async (pags) => { assert.equal(ecu.escritas.length, 0, 'backup antes de escrever'); backup = pags; return 'bk1'; },
  });
  assert.deepEqual(r, { alteradas: [2, 4], backup: 'bk1' });
  assert.deepEqual(backup.map((p) => p.n), [1, 2, 3, 4]);
  assert.deepEqual([...backup[3].dados], [...original[3]]);
  assert.deepEqual(ecu.burns, [2, 4]);
  assert.equal(ecu.eeprom[3][22], 60);
  assert.equal(ecu.eeprom[3][19], 57);
  assert.equal(ecu.eeprom[1][200], 1);
  assert.equal(ecu.eeprom[0][0], original[0][0], 'byte fora da máscara fica');
  assert.ok(ecu.escritas.every((e) => e.len < 10), 'só os trechos que mudam');
  assert.equal(ecu.pendente, false);
});

test('burn chamado durante o atraso: espera o pendente limpar', async () => {
  const ecu = new EcuFalsa([128, 128]);
  const tune = tuneDe(ecu, [[2, 5, 99]]);
  let dormiu = 0;
  const sleep = async (ms) => { dormiu += ms; if (ms === BURN_DEFER_MS) return; await ecu.sleep(ms); };
  // sem esperar o atraso, o burn só marca pendente; o loop grava depois
  await gravarTune(ecu, tune, { sleep, salvarBackup: async () => 'bk' });
  assert.equal(ecu.eeprom[1][5], 99);
  assert.ok(dormiu > BURN_DEFER_MS, 'consultou o pendente');
});

test('nada muda: não faz backup, não escreve nem grava', async () => {
  const ecu = new EcuFalsa([128]);
  const tune = tuneDe(ecu, []);
  ecu.ram[0][0] = 0x55; ecu.eeprom[0][0] = 0x55;
  // byte 0 está fora da máscara; o resto é igual
  let pediuBackup = false;
  const r = await gravarTune(ecu, tune, { sleep: ecu.sleep, salvarBackup: async () => { pediuBackup = true; return 'bk'; } });
  assert.deepEqual(r, { alteradas: [], backup: null });
  assert.equal(pediuBackup, false, 'sem mudança, sem backup');
  assert.equal(ecu.escritas.length, 0);
  assert.equal(ecu.burns.length, 0);
});

test('recusas: assinatura, motor ligado, backup falhou — sem escrever', async () => {
  const e1 = new EcuFalsa([128]);
  await assert.rejects(gravarTune(e1, { ...tuneDe(e1, [[1, 3, 1]]), assinatura: 'speeduino 202402' }, { salvarBackup: async () => 'x' }), /firmware/);
  const e2 = new EcuFalsa([128], { rpm: 800 });
  await assert.rejects(gravarTune(e2, tuneDe(e2, [[1, 3, 1]]), { salvarBackup: async () => 'x' }), /motor está ligado/);
  const e3 = new EcuFalsa([128]);
  await assert.rejects(gravarTune(e3, tuneDe(e3, [[1, 3, 1]]), { salvarBackup: async () => { throw new Error('HTTP 500'); } }), /HTTP 500/);
  const e4 = new EcuFalsa([128]);
  await assert.rejects(gravarTune(e4, tuneDe(e4, [[1, 3, 1]]), { salvarBackup: async () => null }), /backup/);
  for (const e of [e1, e2, e3, e4]) assert.equal(e.escritas.length, 0);
  const e5 = new EcuFalsa([128]);
  await assert.rejects(gravarTune(e5, tuneDe(e5, [[1, 3, 1]])), /backup/);
});

test('escrita não confere: para antes de qualquer burn', async () => {
  const ecu = new EcuFalsa([128, 128]);
  ecu.estragar = 2;
  const tune = tuneDe(ecu, [[1, 3, 1], [2, 3, 1]]);
  await assert.rejects(gravarTune(ecu, tune, { sleep: ecu.sleep, salvarBackup: async () => 'bk' }), /NADA foi gravado/);
  assert.equal(ecu.burns.length, 0);
  assert.notEqual(ecu.ram[0][3], ecu.eeprom[0][3], 'a página 1 ficou só na RAM');
});
