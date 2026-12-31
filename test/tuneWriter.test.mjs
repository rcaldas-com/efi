// Gravação da tune na ECU com uma Speeduino simulada (RAM + EEPROM, burn
// adiado de 1s depois de escrita, bit de burn pendente).
// Rodar: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gravarTune, gravarCalibracaoTps, mesclar, trechosDiferentes, bytesParaB64, b64ParaBytes, BURN_DEFER_MS } from '../src/js/tuneWriter.js';
import { PAGE_SIZES } from '../src/js/speeduino.js';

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
  assert.deepEqual(r, { alteradas: [2, 4], backup: 'bk1', tps: 'base' });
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
  assert.deepEqual(r, { alteradas: [], backup: null, tps: 'base' });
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

// ---- acelerador (TPS): bytes 44 e 45 da página 1 ----

/** ECU com as 15 páginas do firmware e a calibração dada. */
function ecuComTps(min, max, opts) {
  const ecu = new EcuFalsa(PAGE_SIZES, opts);
  ecu.ram[0][44] = min; ecu.ram[0][45] = max;
  ecu.eeprom[0] = ecu.ram[0].slice();
  return ecu;
}
const foraDoTps = (pag) => [...pag].filter((_, i) => i !== 44 && i !== 45);

test('gravar a tune, regra 1: ECU com calibração plausível fica com a dela', async () => {
  const ecu = ecuComTps(30, 235);
  const linhas = [];
  const r = await gravarTune(ecu, tuneDe(ecu, [[1, 44, 12], [1, 45, 200], [1, 43, 77], [1, 46, 78]]), {
    sleep: ecu.sleep, salvarBackup: async () => 'bk', calibracao: { min: 40, max: 220 }, log: (t) => linhas.push(t),
  });
  assert.equal(r.tps, 'ecu');
  assert.deepEqual([...ecu.eeprom[0].slice(43, 47)], [77, 30, 235, 78], 'vizinhos gravados, 44 e 45 intactos');
  assert.ok(linhas.some((t) => /mantida a calibração que já está na ECU \(30 a 235\)/.test(t)));
});

test('regra 1 sozinha: só a calibração difere da base → nada a gravar', async () => {
  const ecu = ecuComTps(30, 130); // curso 100: no limite, ainda vale
  const tune = tuneDe(ecu, [[1, 44, 12], [1, 45, 200]]);
  const r = await gravarTune(ecu, tune, { sleep: ecu.sleep, salvarBackup: async () => 'bk' });
  assert.deepEqual(r, { alteradas: [], backup: null, tps: 'ecu' });
  assert.equal(ecu.escritas.length, 0);
});

test('regra 2: ECU sem calibração plausível usa a salva no carro', async () => {
  for (const [min, max] of [[0, 0], [255, 255], [30, 129], [235, 30]]) {
    const ecu = ecuComTps(min, max);
    const linhas = [];
    const r = await gravarTune(ecu, tuneDe(ecu, [[1, 44, 12], [1, 45, 200]]), {
      sleep: ecu.sleep, salvarBackup: async () => 'bk', calibracao: { min: 40, max: 220 }, log: (t) => linhas.push(t),
    });
    assert.equal(r.tps, 'salva');
    assert.deepEqual([...ecu.eeprom[0].slice(44, 46)], [40, 220], `ECU ${min}-${max}`);
    assert.ok(linhas.some((t) => /usando a salva no carro/.test(t)));
  }
});

test('regra 3: sem calibração na ECU nem salva, usa a da base e avisa', async () => {
  const ecu = ecuComTps(0, 0);
  const linhas = [];
  const r = await gravarTune(ecu, tuneDe(ecu, [[1, 44, 12], [1, 45, 200]]), {
    sleep: ecu.sleep, salvarBackup: async () => 'bk', log: (t) => linhas.push(t),
  });
  assert.equal(r.tps, 'base');
  assert.deepEqual([...ecu.eeprom[0].slice(44, 46)], [12, 200]);
  assert.ok(linhas.some((t) => /É preciso calibrar/.test(t)));
});

test('calibrar: só os bytes 44 e 45 mudam, backup de tudo antes, burn só da página 1', async () => {
  const ecu = ecuComTps(12, 200);
  const original = ecu.ram.map((p) => p.slice());
  let backup = null;
  const r = await gravarCalibracaoTps(ecu, { fechado: 30, aberto: 235 }, {
    sleep: ecu.sleep,
    salvarBackup: async (pags) => { assert.equal(ecu.escritas.length, 0, 'backup antes de escrever'); backup = pags; return 'bk1'; },
  });
  assert.deepEqual(r, { alteradas: [1], backup: 'bk1', antes: { min: 12, max: 200 }, min: 31, max: 234 });
  assert.deepEqual(ecu.escritas, [{ n: 1, off: 44, len: 2 }]);
  assert.deepEqual(ecu.burns, [1]);
  assert.deepEqual([...ecu.eeprom[0].slice(44, 46)], [31, 234]);
  assert.deepEqual(foraDoTps(ecu.eeprom[0]), foraDoTps(original[0]));
  for (let i = 1; i < PAGE_SIZES.length; i++) assert.deepEqual([...ecu.ram[i]], [...original[i]]);
  assert.deepEqual(backup.map((p) => p.dados.length), PAGE_SIZES);
  assert.deepEqual([...backup[0].dados], [...original[0]]);
});

test('calibrar com o valor que já está lá: não escreve nem pede backup', async () => {
  const ecu = ecuComTps(31, 234);
  const r = await gravarCalibracaoTps(ecu, { fechado: 30, aberto: 235 }, { sleep: ecu.sleep, salvarBackup: async () => assert.fail('backup') });
  assert.deepEqual(r, { alteradas: [], backup: null, antes: { min: 31, max: 234 }, min: 31, max: 234 });
  assert.equal(ecu.escritas.length, 0);
});

test('calibrar e depois gravar a tune de outro carro: a calibração continua', async () => {
  const ecu = ecuComTps(12, 200);
  const tune = tuneDe(ecu, [[1, 10, 99]]); // base com 12 e 200
  const opts = { sleep: ecu.sleep, salvarBackup: async () => 'bk' };
  await gravarCalibracaoTps(ecu, { fechado: 30, aberto: 235 }, opts);
  await gravarTune(ecu, tune, opts);
  assert.deepEqual([...ecu.eeprom[0].slice(44, 46)], [31, 234]);
  assert.equal(ecu.eeprom[0][10], 99);
});

test('calibrar recusa sem escrever: motor, firmware, curso curto, invertido, backup', async () => {
  const bom = { fechado: 30, aberto: 235 };
  const ok = async () => 'bk';
  const casos = [
    [{ rpm: 800 }, bom, ok, /motor está ligado/],
    [{}, { fechado: 30, aberto: 129 }, ok, /mínimo 100/],
    [{}, { fechado: 235, aberto: 30 }, ok, /invertido.*fiação/],
    [{}, bom, async () => { throw new Error('HTTP 500'); }, /HTTP 500/],
    [{}, bom, async () => null, /não confirmou o backup/],
    [{}, bom, undefined, /onde guardar o backup/],
  ];
  for (const [opts, medida, salvarBackup, erro] of casos) {
    const ecu = ecuComTps(12, 200, opts);
    await assert.rejects(gravarCalibracaoTps(ecu, medida, { sleep: ecu.sleep, salvarBackup }), erro);
    assert.equal(ecu.escritas.length + ecu.burns.length, 0, String(erro));
  }
  const outra = ecuComTps(12, 200);
  outra.readSignature = async () => 'speeduino 202402';
  await assert.rejects(gravarCalibracaoTps(outra, bom, { salvarBackup: ok }), /firmware da ECU/);
  assert.equal(outra.escritas.length, 0);
});

test('motor ligado enquanto o backup subia: não escreve', async () => {
  const ecu = ecuComTps(12, 200);
  await assert.rejects(gravarCalibracaoTps(ecu, { fechado: 30, aberto: 235 }, {
    sleep: ecu.sleep, salvarBackup: async () => { ecu.rpm = 900; return 'bk'; },
  }), /motor está ligado/);
  assert.equal(ecu.escritas.length, 0);
});

test('tune de firmware que o site não conhece: recusa (não saberia onde está o TPS)', async () => {
  const ecu = ecuComTps(30, 235);
  ecu.readSignature = async () => 'speeduino 202609';
  await assert.rejects(gravarTune(ecu, { ...tuneDe(ecu, [[1, 3, 1]]), assinatura: 'speeduino 202609' }, { salvarBackup: async () => 'bk' }), /só grava no/);
  assert.equal(ecu.escritas.length, 0);
});
