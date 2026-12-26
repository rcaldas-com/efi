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

/**
 * sd: SpeeduinoManager conectado. tune: resposta do GET tune do car app.
 * salvarBackup(paginas: [{n, dados: Uint8Array}]) → id do backup (lança se
 * falhar). Devolve { alteradas: [n], backup }.
 */
export async function gravarTune(sd, tune, { log = () => {}, onProgresso = () => {}, salvarBackup, sleep } = {}) {
  const dormir = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  if (typeof salvarBackup !== 'function') throw new Error('sem onde guardar o backup');

  const assinatura = await sd.readSignature();
  if (!assinatura) throw new Error('a ECU não respondeu (TunerStudio aberto na mesma porta?)');
  if (assinatura !== tune.assinatura) {
    throw new Error(`o firmware da ECU é "${assinatura}" e a tune é de "${tune.assinatura}" — grave o firmware do carro antes`);
  }
  const vivo = await sd.readOutputChannels();
  if (vivo?.rpm == null) throw new Error('não consegui ler a rotação da ECU');
  if (vivo.rpm > 0) throw new Error(`o motor está ligado (${vivo.rpm} rpm) — desligue o motor e deixe só a ignição ligada`);
  log(`✓ ${assinatura}, motor parado`);

  const pags = tune.paginas.map((p) => ({
    n: p.n, tamanho: p.tamanho, dados: b64ParaBytes(p.dados), mascara: b64ParaBytes(p.mascara),
  }));
  for (const p of pags) {
    if (p.dados.length !== p.tamanho || p.mascara.length !== p.tamanho) throw new Error(`página ${p.n} da tune veio com tamanho errado`);
  }
  const total = pags.length * 2;
  let feito = 0;

  log('lendo a tune atual da ECU…');
  const antes = [];
  for (const p of pags) {
    antes.push({ n: p.n, dados: await sd.readPage(p.n, p.tamanho) });
    onProgresso('lendo', ++feito, total);
  }
  const plano = pags.map((p, k) => {
    const final = mesclar(antes[k].dados, p.dados, p.mascara);
    return { p, final, trechos: trechosDiferentes(antes[k].dados, final) };
  });
  if (!plano.some((x) => x.trechos.length)) {
    log('✓ a ECU já estava com esta tune — nada a gravar');
    return { alteradas: [], backup: null };
  }
  log('guardando o backup no servidor…');
  const backup = await salvarBackup(antes);
  if (!backup) throw new Error('o servidor não confirmou o backup — nada foi gravado');
  log(`✓ backup ${backup}`);

  const alteradas = [];
  for (const { p, final, trechos } of plano) {
    if (trechos.length) {
      for (const t of trechos) await sd.writePage(p.n, t.inicio, final.subarray(t.inicio, t.fim));
      const lido = await sd.readPage(p.n, p.tamanho);
      if (!iguais(lido, final)) {
        throw new Error(`a página ${p.n} não ficou como escrita. NADA foi gravado na memória permanente: desligue e ligue a ignição para a ECU voltar ao que era`);
      }
      const bytes = trechos.reduce((s, t) => s + t.fim - t.inicio, 0);
      log(`página ${p.n}: ${bytes} byte(s) na RAM, conferido`);
      alteradas.push(p.n);
    }
    onProgresso('escrevendo', ++feito, total);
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
  for (const { p, final, trechos } of plano) {
    if (!trechos.length) continue;
    const lido = await sd.readPage(p.n, p.tamanho);
    if (!iguais(lido, final)) throw new Error(`a página ${p.n} mudou depois da gravação — confira no TunerStudio`);
  }
  log('✓ gravado e conferido');
  return { alteradas, backup };
}
