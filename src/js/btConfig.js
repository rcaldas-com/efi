// Configuração do módulo Bluetooth (HC-05/HC-06) do slot da Speeduino v0.4 ou v0.3
// pela própria ECU, ligada na USB — sem conversor USB-serial.
//
// No slot o módulo fica na Serial0 (a mesma da USB) e o EN/KEY do HC-05
// no D3 (v0.4.4d) ou no D15 (v0.3.7); quem escolhe o pino é o firmware. O firmware com BT_AT_CONFIG (patch no
// obd2/firmware, speeduino/bt_at.h) só sabe fazer UMA troca AT por comando
// 'Y': põe a Serial0 na velocidade pedida, sobe o KEY se pedido, manda o
// texto, junta a resposta e volta a 115200. Toda a lógica (detecção, HC-05 ×
// HC-06, ordem dos comandos) é daqui — módulo novo se resolve no navegador,
// sem regravar firmware.
//
// HC-05 (firmware 2.0/3.0): com o KEY alto depois de ligado entra no "mini
// AT" na velocidade atual; comandos com CR/LF (AT+NAME=x, AT+UART=…). Um
// AT+RESET com o KEY ainda alto reinicia no AT completo a 38400 — por isso o
// reset sai com timeout 0 (o firmware solta o KEY logo após o envio) e, se
// mesmo assim cair no AT completo, um 2º reset vai com o KEY baixo.
// HC-06: em AT sempre que não tem ninguém conectado nele, sem KEY. O
// "linvor" não usa CR/LF (o fim do comando é o silêncio: AT → OK,
// AT+NAMEx → OKsetname, AT+PIN1234 → OKsetPIN, AT+BAUD8 → OK115200, que vale
// na hora); clones mais novos (HC-06 3.x, JDY-31) querem CR/LF.

export const BTAT_VERSION = 1;
export const FLAG_KEY = 0x01;
export const FLAG_KEEP_KEY = 0x02;
export const STATUS = {
  OK: 0, ENGINE_RUNNING: 1, KEY_UNAVAILABLE: 2, BAD_REQUEST: 3, NOT_PRIMARY: 4, BUSY: 5,
};
const SERIAL_RC_OK = 0x00;
const SERIAL_RC_UKWN_ERR = 0x83;
const BAUD_CODES = { 9600: 0, 19200: 1, 38400: 2, 57600: 3, 115200: 4 };
// Ordem de tentativa na detecção: 115200 é o que queremos (e o que já foi
// configurado antes), 9600 é o de fábrica do HC-06 e do HC-05 em dados,
// 38400 o do AT completo do HC-05.
export const PROBE_BAUDS = [115200, 9600, 38400, 57600, 19200];
export const TARGET_BAUD = 115200;
const MAX_TX = 64;
const MAX_MS = 3000;

const STATUS_MSG = {
  [STATUS.ENGINE_RUNNING]: 'motor girando — desligue o motor (pode deixar a ignição ligada)',
  [STATUS.KEY_UNAVAILABLE]: 'o pino KEY do HC-05 não está livre: na v0.4 é o D3 (VVT2 desligado), na v0.3 o D15 (Serial3 desligada e firmware atualizado); outras placas não têm',
  [STATUS.BAD_REQUEST]: 'pedido inválido (versão do efi e do firmware não batem?)',
  [STATUS.NOT_PRIMARY]: 'o comando precisa vir pela USB (Serial0), não pela Serial3',
  [STATUS.BUSY]: 'tooth/composite logger ligado — desligue no TunerStudio',
};

export class BtAtError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'BtAtError';
    this.status = status;
  }
}

export function validateName(name) {
  return /^[A-Za-z0-9_-]{1,20}$/.test(name ?? '');
}

export function validatePin(pin) {
  return /^\d{4}$/.test(pin ?? '');
}

/** Payload do comando 'Y' (formato em bt_at.h). */
export function buildRequest({ text = '', baud = TARGET_BAUD, key = false, keepKey = false, waitMs = 0, timeoutMs = 500 }) {
  const tx = new TextEncoder().encode(text);
  if (!(baud in BAUD_CODES)) throw new BtAtError(`velocidade não suportada: ${baud}`);
  if (tx.length > MAX_TX) throw new BtAtError('comando AT longo demais');
  if (waitMs < 0 || waitMs > MAX_MS || timeoutMs < 0 || timeoutMs > MAX_MS) throw new BtAtError('tempo fora do limite');
  const out = new Uint8Array(9 + tx.length);
  out[0] = 0x59; // 'Y'
  out[1] = BTAT_VERSION;
  out[2] = (key ? FLAG_KEY : 0) | (keepKey ? FLAG_KEEP_KEY : 0);
  out[3] = BAUD_CODES[baud];
  out[4] = waitMs & 0xff; out[5] = waitMs >> 8;
  out[6] = timeoutMs & 0xff; out[7] = timeoutMs >> 8;
  out[8] = tx.length;
  out.set(tx, 9);
  return out;
}

/** Resposta do 'Y' → {status, text}; firmware sem a opção vira erro. */
export function parseResponse(payload) {
  if (!payload || payload.length < 1) throw new BtAtError('a ECU não respondeu');
  if (payload[0] === SERIAL_RC_UKWN_ERR) {
    throw new BtAtError('este firmware não tem a configuração do Bluetooth (opção BT_AT_CONFIG) — atualize o firmware');
  }
  if (payload[0] !== SERIAL_RC_OK || payload.length < 2) throw new BtAtError(`resposta inesperada da ECU (0x${payload[0].toString(16)})`);
  return { status: payload[1], text: new TextDecoder('latin1').decode(payload.slice(2)) };
}

/** "+NAME:Speeduino\r\nOK\r\n" → "Speeduino" (HC-05). */
function field(text, key) {
  const m = new RegExp(`\\+${key}:\\s*"?([^"\\r\\n]*)"?`).exec(text);
  return m ? m[1].trim() : null;
}

const ok = (text) => /OK/.test(text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class BtConfigurator {
  /** ecu: precisa de sendCommandScan(payload, timeoutMs) (SpeeduinoManager).
   * log(texto): progresso legível. sleepFn: troca nos testes. */
  constructor(ecu, { log = () => {}, sleepFn = sleep } = {}) {
    this.ecu = ecu;
    this.log = log;
    this.sleep = sleepFn;
  }

  /** Uma troca AT. Devolve o texto recebido do módulo ('' se nada).
   * Status ≠ OK vira BtAtError (exceto KEY_UNAVAILABLE com allowNoKey). */
  async exchange(text, opts = {}) {
    const req = buildRequest({ text, ...opts });
    const baud = opts.baud ?? TARGET_BAUD;
    // 10 bits por byte na velocidade do módulo + folga da USB/laço da ECU
    const budget = (opts.waitMs ?? 0) + (opts.timeoutMs ?? 500) + Math.ceil((req.length * 10000) / baud) + 800;
    let payload = await this.ecu.sendCommandScan(req, budget);
    if (!payload) payload = await this.ecu.sendCommandScan(req, budget); // 1 retry: a troca pode ter atravessado lixo
    const res = parseResponse(payload);
    if (res.status !== STATUS.OK) throw new BtAtError(STATUS_MSG[res.status] || `status ${res.status}`, res.status);
    return res.text;
  }

  /** Acha o módulo: {type:'HC-05'|'HC-06', baud, ...}. Erro se nenhum responde. */
  async detect() {
    let keyOk = true;
    for (const baud of PROBE_BAUDS) {
      this.log(`HC-05? AT com KEY alto a ${baud}…`);
      let r;
      try {
        r = await this.exchange('AT\r\n', { baud, key: true, waitMs: 100, timeoutMs: 500 });
      } catch (e) {
        if (e.status === STATUS.KEY_UNAVAILABLE) { keyOk = false; this.log(`(${e.message} — só dá pra procurar HC-06)`); break; }
        throw e;
      }
      if (!ok(r)) continue;
      const info = await this._hc05Info(baud);
      if (info) return info;
      this.log('respondeu OK, mas não como HC-05');
      break; // um HC-06 em AT também diz OK: segue pra detecção dele
    }
    for (const baud of PROBE_BAUDS) {
      for (const crlf of [false, true]) {
        this.log(`HC-06? AT${crlf ? ' (CR/LF)' : ''} a ${baud}…`);
        const r = await this.exchange(crlf ? 'AT\r\n' : 'AT', { baud, timeoutMs: crlf ? 800 : 1500 });
        if (!ok(r)) continue;
        const v = await this.exchange(crlf ? 'AT+VERSION\r\n' : 'AT+VERSION', { baud, timeoutMs: 1500 });
        const version = v.replace(/^OK/, '').replace(/[\r\n]+/g, ' ').trim() || null;
        return { type: 'HC-06', baud, crlf, version };
      }
    }
    throw new BtAtError(keyOk
      ? 'nenhum módulo respondeu. Confira se está encaixado no slot, se ninguém está conectado nele pelo Bluetooth (luz piscando rápido) e se a placa é a v0.4 ou a v0.3'
      : 'nenhum HC-06 respondeu, e o HC-05 precisa do pino KEY (D3 na v0.4, D15 na v0.3)');
  }

  async _hc05Info(baud) {
    const q = (cmd) => this.exchange(`AT+${cmd}?\r\n`, { baud, key: true, waitMs: 100, timeoutMs: 1000 });
    const version = field(await q('VERSION'), 'VERSION');
    if (version == null) return null;
    const name = field(await q('NAME'), 'NAME');
    const pin = field(await q('PSWD'), 'PSWD') ?? field(await q('PIN'), 'PIN');
    const uart = field(await q('UART'), 'UART');
    const role = field(await q('ROLE'), 'ROLE');
    // firmware 3.x quer a senha entre aspas (AT+PSWD="1234")
    return { type: 'HC-05', baud, version, name, pin, uart, role, v3: /^3\./.test(version.replace(/^[^\d]*/, '')) };
  }

  /** Grava nome, PIN e 115200 no módulo detectado e confere no fim.
   * Devolve {verified, message}. */
  async configure(info, { name, pin }) {
    if (!validateName(name)) throw new BtAtError('nome: 1 a 20 caracteres, só letras, números, - e _');
    if (!validatePin(pin)) throw new BtAtError('PIN: 4 dígitos');
    return info.type === 'HC-05' ? this._configureHc05(info, name, pin) : this._configureHc06(info, name, pin);
  }

  async _cmd05(baud, cmd, key = true) {
    this.log(`→ ${cmd}`);
    const r = await this.exchange(`${cmd}\r\n`, { baud, key, waitMs: 100, timeoutMs: 1000 });
    this.log(`← ${r.trim() || '(nada)'}`);
    if (!ok(r)) throw new BtAtError(`o módulo recusou ${cmd}: ${r.trim() || 'sem resposta'}`);
    return r;
  }

  async _configureHc05(info, name, pin) {
    const b = info.baud;
    await this._cmd05(b, 'AT+ROLE=0');
    await this._cmd05(b, `AT+NAME=${name}`);
    await this._cmd05(b, info.v3 ? `AT+PSWD="${pin}"` : `AT+PSWD=${pin}`);
    await this._cmd05(b, `AT+UART=${TARGET_BAUD},0,0`);
    this.log('→ AT+RESET (soltando o KEY na hora pra voltar ao modo de dados)');
    await this.exchange('AT+RESET\r\n', { baud: b, key: true, timeoutMs: 0 });
    await this.sleep(1500);
    if (await this._hc05Alive()) return this._hc05Verify(name);
    // Caiu no AT completo (KEY ainda alto no boot): lá o KEY não importa,
    // então o reset vai com ele baixo e o módulo volta em dados.
    this.log('não voltou a 115200; procurando no AT completo (38400)…');
    const r = await this.exchange('AT\r\n', { baud: 38400, timeoutMs: 500 });
    if (ok(r)) {
      this.log('→ AT+RESET (KEY baixo)');
      await this.exchange('AT+RESET\r\n', { baud: 38400, timeoutMs: 300 });
      await this.sleep(1500);
      if (await this._hc05Alive()) return this._hc05Verify(name);
    }
    return {
      verified: false,
      message: 'gravado, mas o módulo não confirmou a velocidade nova. Desligue a ECU (inclusive tirando a USB), ligue e detecte de novo.',
    };
  }

  async _hc05Alive() {
    return ok(await this.exchange('AT\r\n', { baud: TARGET_BAUD, key: true, waitMs: 100, timeoutMs: 500 }));
  }

  async _hc05Verify(name) {
    const got = field(await this.exchange('AT+NAME?\r\n', { baud: TARGET_BAUD, key: true, waitMs: 100, timeoutMs: 1000 }), 'NAME');
    if (got != null && got !== name) {
      return { verified: false, message: `responde a ${TARGET_BAUD}, mas com o nome "${got}"` };
    }
    return { verified: true, message: `pronto: "${name}" a ${TARGET_BAUD}. Pareie de novo no celular (nome e PIN mudaram).` };
  }

  async _configureHc06(info, name, pin) {
    const end = info.crlf ? '\r\n' : '';
    let baud = info.baud;
    const cmd = async (c) => {
      this.log(`→ ${c}`);
      const r = await this.exchange(c + end, { baud, timeoutMs: 1500 });
      this.log(`← ${r.trim() || '(nada)'}`);
      if (!ok(r)) throw new BtAtError(`o módulo recusou ${c}: ${r.trim() || 'sem resposta'}`);
    };
    await cmd(`AT+NAME${name}`);
    await cmd(`AT+PIN${pin}`);
    if (baud !== TARGET_BAUD) {
      await cmd('AT+BAUD8'); // 8 = 115200; vale na hora
      baud = TARGET_BAUD;
      await this.sleep(500);
    }
    const r = await this.exchange('AT' + end, { baud: TARGET_BAUD, timeoutMs: 1500 });
    if (!ok(r)) {
      return { verified: false, message: 'gravado, mas não respondeu a 115200. Desligue e ligue a ECU e detecte de novo.' };
    }
    return { verified: true, message: `pronto: "${name}" a ${TARGET_BAUD}. Pareie de novo no celular (nome e PIN mudaram).` };
  }
}

/** Resumo do detect() pra tela. */
export function describe(info) {
  if (info.type === 'HC-05') {
    const parts = [`HC-05 a ${info.baud}`];
    if (info.version) parts.push(`firmware ${info.version}`);
    if (info.name) parts.push(`nome "${info.name}"`);
    if (info.pin) parts.push(`PIN ${info.pin}`);
    if (info.uart) parts.push(`UART ${info.uart}`);
    if (info.role != null) parts.push(info.role === '0' ? 'escravo' : `role ${info.role}`);
    return parts.join(' · ');
  }
  return [`HC-06 a ${info.baud}`, info.crlf ? 'comandos com CR/LF' : 'linvor (sem CR/LF)', info.version].filter(Boolean).join(' · ');
}
