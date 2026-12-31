// Grava na ECU a tune do carro (base aprovada + ajustes do dono), vinda do
// car app (GET /api/efi/cars/:id/tune → `paginas` já com os ajustes, cada
// uma com `dados` e `mascara` em base64).
//
// Máscara: 0xff nos bytes que a base define (o que o .msq do TunerStudio
// tem), 0x00 no resto — byte fora da máscara fica como está na ECU. O que
// sai é (ecu & ~mascara) | (dados & mascara).
//
// Ordem, pra nunca deixar a EEPROM pela metade:
//   1. confere a assinatura do firmware e que o motor está parado;
//   2. lê todas as páginas; se alguma vai mudar, manda todas pro servidor
//      como backup — sem backup salvo, nada é escrito;
//   3. escreve na RAM só as páginas que mudam e lê cada uma de volta;
//      qualquer diferença para tudo ANTES do burn (desligar e ligar a
//      ignição volta ao que estava na EEPROM);
//   4. espera o atraso de 1s que o firmware põe depois de cada escrita
//      ('M' → deferEEPROMWritesUntil) e manda o burn ('b') das páginas
//      alteradas;
//   5. espera o burn pendente (status4 bit 4) limpar — o firmware grava
//      em blocos entre uma volta e outra do loop — e lê de novo pra conferir.
//
// A calibração do acelerador (gravarCalibracaoTps) usa a mesma sequência,
// mudando só os dois bytes dela; e gravar a tune nunca a desfaz (escolherTps).
import { EXPECTED_SIGNATURE, PAGE_SIZES } from './speeduino.js';
import { TPS_PAGINA, TPS_MIN, TPS_MAX, avaliar, erroMotor, escolherTps, lerTps } from './tpsCalib.js';

export const BURN_DEFER_MS = 1200; // EEPROM_DEFER_DELAY do firmware é 1s
const BURN_TIMEOUT_MS = 20000;

export function b64ParaBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function bytesParaB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Página final = o que fica na ECU depois de aplicar a base mascarada. */
export function mesclar(ecu, dados, mascara) {
  const out = new Uint8Array(ecu.length);
  for (let i = 0; i < ecu.length; i++) out[i] = (ecu[i] & ~mascara[i]) | (dados[i] & mascara[i]);
  return out;
}

/** Trechos contíguos diferentes entre duas páginas: [{inicio, fim}) — o 'M'
 * só manda o que muda (menos escrita na RAM e na serial). */
export function trechosDiferentes(a, b, juntarAte = 8) {
  const trechos = [];
  let i = 0;
  while (i < a.length) {
    if (a[i] === b[i]) { i++; continue; }
    let fim = i + 1;
    let igual = 0;
    for (let j = fim; j < a.length; j++) {
      if (a[j] !== b[j]) { fim = j + 1; igual = 0; } else if (++igual > juntarAte) break;
    }
    trechos.push({ inicio: i, fim });
    i = fim;
  }
  return trechos;
}

const iguais = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

const relogio = (sleep) => sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

async function conferirParado(sd) {
  const erro = erroMotor(await sd.readOutputChannels());
  if (erro) throw new Error(erro);
}

/** Firmware esperado e motor parado, senão lança. */
async function conferirEcu(sd, esperada, log, textoDiferente) {
  const assinatura = await sd.readSignature();
  if (!assinatura) throw new Error('a ECU não respondeu (TunerStudio aberto na mesma porta?)');
  if (assinatura !== esperada) throw new Error(textoDiferente(assinatura));
  await conferirParado(sd);
  log(`✓ ${assinatura}, motor parado`);
}

/** Lê páginas [{n, tamanho}] → [{n, dados}]. */
async function lerPaginas(sd, pags, aoLer) {
  const out = [];
  for (const p of pags) {
    out.push({ n: p.n, dados: await sd.readPage(p.n, p.tamanho) });
    aoLer();
  }
  return out;
}

/**
 * Passos 2 a 5 (ver o topo). antes: todas as páginas lidas da ECU; finais:
 * [{n, final}] como têm de ficar. Escreve só os trechos diferentes. Devolve
 * { alteradas: [n], backup } — sem diferença, nada é escrito nem guardado.
 */
async function escreverNaEcu(sd, antes, finais, { log, salvarBackup, dormir, aoEscrever, textoIgual }) {
  if (typeof salvarBackup !== 'function') throw new Error('sem onde guardar o backup');
  const plano = finais.map(({ n, final }) => ({
    n, final, trechos: trechosDiferentes(antes.find((p) => p.n === n).dados, final),
  }));
  if (!plano.some((x) => x.trechos.length)) {
    log(textoIgual);
    return { alteradas: [], backup: null };
  }
  log('guardando o backup no servidor…');
  const backup = await salvarBackup(antes);
  if (!backup) throw new Error('o servidor não confirmou o backup — nada foi gravado');
  log(`✓ backup ${backup}`);
  // Ler e mandar o backup leva alguns segundos: o motor pode ter sido ligado.
  await conferirParado(sd);

  const alteradas = [];
  for (const { n, final, trechos } of plano) {
    if (trechos.length) {
      for (const t of trechos) await sd.writePage(n, t.inicio, final.subarray(t.inicio, t.fim));
      const lido = await sd.readPage(n, final.length);
      if (!iguais(lido, final)) {
        throw new Error(`a página ${n} não ficou como escrita. NADA foi gravado na memória permanente: desligue e ligue a ignição para a ECU voltar ao que era`);
      }
      const bytes = trechos.reduce((s, t) => s + t.fim - t.inicio, 0);
      log(`página ${n}: ${bytes} byte(s) na RAM, conferido`);
      alteradas.push(n);
    }
    aoEscrever();
  }

  // Burn logo depois de um 'M' só marca pendente e grava tudo mais tarde;
  // passado o atraso, grava na hora (e o pendente cobre o que não coube).
  await dormir(BURN_DEFER_MS);
  log(`gravando na memória permanente: página(s) ${alteradas.join(', ')}…`);
  for (const n of alteradas) await sd.burnPage(n);
  const limite = Date.now() + BURN_TIMEOUT_MS;
  for (;;) {
    const d = await sd.readOutputChannels();
    if (d?.burnPending === 0) break;
    if (Date.now() > limite) throw new Error('a ECU não terminou de gravar em 20s — não desligue a ignição; conecte o TunerStudio e mande gravar (Burn)');
    await dormir(250);
  }
  for (const { n, final, trechos } of plano) {
    if (!trechos.length) continue;
    const lido = await sd.readPage(n, final.length);
    if (!iguais(lido, final)) throw new Error(`a página ${n} mudou depois da gravação — confira no TunerStudio`);
  }
  log('✓ gravado e conferido');
  return { alteradas, backup };
}

/** Páginas da tune com a calibração do acelerador que vale (escolherTps),
 * decidida com o que foi lido da ECU. */
function comTps(pags, antes, calibracao, log) {
  const k = pags.findIndex((p) => p.n === TPS_PAGINA);
  if (k < 0) return { pags, tps: 'ecu' }; // a tune não mexe nessa página
  const p = { ...pags[k], dados: pags[k].dados.slice(), mascara: pags[k].mascara.slice() };
  const naBase = p.mascara[TPS_MIN] === 0xff && p.mascara[TPS_MAX] === 0xff;
  const r = escolherTps(lerTps(antes.find((x) => x.n === TPS_PAGINA).dados), calibracao, naBase ? lerTps(p.dados) : null);
  if (r.origem === 'ecu') p.mascara.fill(0, TPS_MIN, TPS_MAX + 1);
  if (r.valor) {
    p.dados[TPS_MIN] = r.valor.min;
    p.dados[TPS_MAX] = r.valor.max;
    p.mascara.fill(0xff, TPS_MIN, TPS_MAX + 1);
  }
  log(r.texto);
  return { pags: pags.map((x, i) => (i === k ? p : x)), tps: r.origem };
}

/**
 * sd: SpeeduinoManager conectado. tune: resposta do GET tune do car app.
 * calibracao: a do acelerador salva no carro ({min, max}) ou null.
 * salvarBackup(paginas: [{n, dados: Uint8Array}]) → id do backup (lança se
 * falhar). Devolve { alteradas: [n], backup, tps: 'ecu'|'salva'|'base' }.
 */
export async function gravarTune(sd, tune, { log = () => {}, onProgresso = () => {}, salvarBackup, calibracao = null, sleep } = {}) {
  if (typeof salvarBackup !== 'function') throw new Error('sem onde guardar o backup');
  // Os bytes do acelerador (e os dados ao vivo) são os deste firmware: em
  // outro, gravar poderia desfazer a calibração sem ninguém ver.
  if (tune.assinatura !== EXPECTED_SIGNATURE) {
    throw new Error(`a tune é do firmware "${tune.assinatura}" e este site só grava no "${EXPECTED_SIGNATURE}"`);
  }
  await conferirEcu(sd, tune.assinatura, log, (a) => `o firmware da ECU é "${a}" e a tune é de "${tune.assinatura}" — grave o firmware do carro antes`);

  const daTune = tune.paginas.map((p) => ({
    n: p.n, tamanho: p.tamanho, dados: b64ParaBytes(p.dados), mascara: b64ParaBytes(p.mascara),
  }));
  for (const p of daTune) {
    if (p.dados.length !== p.tamanho || p.mascara.length !== p.tamanho) throw new Error(`página ${p.n} da tune veio com tamanho errado`);
  }
  const total = daTune.length * 2;
  let feito = 0;

  log('lendo a tune atual da ECU…');
  const antes = await lerPaginas(sd, daTune, () => onProgresso('lendo', ++feito, total));
  const { pags, tps } = comTps(daTune, antes, calibracao, log);
  const r = await escreverNaEcu(sd, antes, pags.map((p, k) => ({ n: p.n, final: mesclar(antes[k].dados, p.dados, p.mascara) })), {
    log,
    salvarBackup,
    dormir: relogio(sleep),
    aoEscrever: () => onProgresso('escrevendo', ++feito, total),
    textoIgual: '✓ a ECU já estava com esta tune — nada a gravar',
  });
  return { ...r, tps };
}

/**
 * Grava a calibração do acelerador medida no carro (ADC do pedal solto e no
 * fundo): só os dois bytes dela, com a mesma sequência da tune. Não precisa
 * de tune aprovada. Devolve { alteradas, backup, antes: {min,max}, min, max }.
 */
export async function gravarCalibracaoTps(sd, { fechado, aberto }, { log = () => {}, onProgresso = () => {}, salvarBackup, sleep } = {}) {
  if (typeof salvarBackup !== 'function') throw new Error('sem onde guardar o backup');
  const c = avaliar(fechado, aberto);
  if (c.erro) throw new Error(c.erro);
  await conferirEcu(sd, EXPECTED_SIGNATURE, log, (a) => `o firmware da ECU é "${a}" e este site só calibra o "${EXPECTED_SIGNATURE}"`);

  const pags = PAGE_SIZES.map((tamanho, i) => ({ n: i + 1, tamanho }));
  const total = pags.length + 1;
  let feito = 0;
  log('lendo a tune atual da ECU…');
  const antes = await lerPaginas(sd, pags, () => onProgresso('lendo', ++feito, total));
  const pagina = antes.find((p) => p.n === TPS_PAGINA).dados;
  const era = lerTps(pagina);
  const final = pagina.slice();
  final[TPS_MIN] = c.min;
  final[TPS_MAX] = c.max;
  log(`tpsMin ${era.min} → ${c.min}, tpsMax ${era.max} → ${c.max}`);
  const r = await escreverNaEcu(sd, antes, [{ n: TPS_PAGINA, final }], {
    log,
    salvarBackup,
    dormir: relogio(sleep),
    aoEscrever: () => onProgresso('escrevendo', ++feito, total),
    textoIgual: '✓ a ECU já estava com esta calibração — nada a gravar',
  });
  return { ...r, antes: era, min: c.min, max: c.max };
}
