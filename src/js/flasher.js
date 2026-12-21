// Gravação do firmware na Speeduino pelo navegador (bootloader STK500v2 do
// Mega 2560, stk500v2.js), usada pela tela de dev (firmware.html) e pelo
// gravador online (gravar.html). A porta abre a 115200 (o bootloader do
// Mega fala nessa velocidade) e o DTR ao abrir reseta a placa pro
// bootloader. EEPROM (a tune) não é tocada.
import { SerialSession } from './serial.js';
import { Stk500v2, lerIntelHex } from './stk500v2.js';

/** sha256 hex de um texto (o .hex vem como texto; o sha256 publicado é do arquivo). */
export async function sha256Texto(texto) {
  const bytes = new TextEncoder().encode(texto);
  const dig = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(dig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Grava o .hex. Abre o seletor de porta (ou usa `port`), grava, confere a
 * memória e espera o firmware novo responder ao 'S'.
 * @param {string} texto  conteúdo Intel HEX
 * @param {{log?: Function, onProgresso?: Function, sha256?: string, port?: any}} opts
 *   sha256: se vier, o texto tem que bater antes de qualquer coisa ir pra placa
 * @returns {{paginas:number, segundos:number, resposta:string}}
 */
export async function gravarFirmware(texto, { log = () => {}, onProgresso = () => {}, sha256 = null, port = null } = {}) {
  if (sha256) {
    const got = await sha256Texto(texto);
    if (got !== sha256) throw new Error('o arquivo baixado não confere com a versão publicada (sha256) — nada foi gravado');
    log('arquivo conferido (sha256)');
  }
  const imagem = lerIntelHex(texto);
  log(`imagem: ${imagem.tamanho} bytes`);
  const sessao = new SerialSession();
  await sessao.open(115200, undefined, port);
  try {
    if (sessao.bluetooth) throw new Error('gravar só pelo cabo USB (pelo Bluetooth não há reset pro bootloader)');
    const g = new Stk500v2(sessao, { log, onProgresso });
    const t0 = Date.now();
    const r = await g.gravar(imagem);
    const segundos = (Date.now() - t0) / 1000;
    log(`gravado e conferido: ${r.paginas} páginas em ${segundos.toFixed(1)} s`);

    // confere que o firmware novo subiu: comando 'S' (versão, protocolo legado)
    log('esperando o firmware subir…');
    await new Promise((res) => setTimeout(res, 3000));
    sessao.clearBytes();
    await sessao.write('S');
    await sessao.waitForBytes(4, 1500);
    await new Promise((res) => setTimeout(res, 200));
    const resposta = new TextDecoder().decode(sessao.takeBytes(64)).trim();
    log(resposta ? `firmware respondeu: ${resposta}` : 'firmware não respondeu ao "S" (a gravação foi conferida; confira no TunerStudio)');
    return { paginas: r.paginas, segundos, resposta };
  } finally {
    await sessao.close();
  }
}
