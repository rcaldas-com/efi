// Comunicação com a Speeduino via WebSerial, usando o mesmo protocolo
// binário com CRC que o TunerStudio usa — porte do SpeeduinoManager.java,
// mesmos offsets/escalas (todos conferidos contra o .ini do firmware
// modificado deste carro, ver CLAUDE.md do repo).
//
// Envelope de cada requisição/resposta:
//   [tamanho do payload, 2 bytes big-endian]
//   [payload]
//   [CRC32 do payload, 4 bytes big-endian — CRC32 padrão, mesmo algoritmo
//    do java.util.zip.CRC32 que o Android usa]
//
// Somente leitura (mais a leitura de página pro stoich) — nenhum comando de
// escrita/tabela é usado aqui, igual ao Android.
import { SerialSession } from './serial.js';

const BAUD_RATE = 115200;
const WRITE_TIMEOUT_MS = 2000; // não usado diretamente (write() do WebSerial não tem timeout próprio), mantido só de referência
const READ_TIMEOUT_MS = 500;

const OCH_TABLE_ID = 0x30; // SEND_OUTPUT_CHANNELS
const OCH_BLOCK_SIZE = 130; // logger.h: LOG_ENTRY_SIZE
const TS_CAN_ID = 0; // sem CAN, conexão serial direta — mesmo caso do Android

const SERIAL_RC_OK = 0x00;
const SERIAL_RC_BURN_OK = 0x04;
// Pedaço de página por comando 'p'/'M': a resposta do 'p' tem de caber no
// buffer de recepção daqui (ver PAGE_RESPONSE_MAX) e o 'M' no buffer serial
// da Speeduino (257 bytes menos envelope, blockingFactor 251 no ini).
export const PAGE_CHUNK = 128;
const PAGE_RESPONSE_MAX = 2 + 1 + PAGE_CHUNK + 4;
const PAGE_TIMEOUT_MS = 1500;
export const EXPECTED_SIGNATURE = 'speeduino 202501';
// Tamanho de cada página da tune nesse firmware (pageSize do speeduino.ini),
// pra ler a ECU inteira sem depender da tune aprovada.
export const PAGE_SIZES = [128, 288, 288, 128, 288, 128, 240, 384, 192, 192, 288, 192, 128, 288, 256];

// tamanho[2] + SERIAL_RC_OK(1) + bloco(130) + CRC[4], com folga.
const MAX_RESPONSE_SIZE = 2 + 1 + OCH_BLOCK_SIZE + 4 + 8;

// ---- CRC32 padrão (poly 0xEDB88320, forma refletida de 0x04C11DB7) ----
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** Primeiro quadro válido (tamanho[2] + payload + CRC32[4]) em bytes que
 * podem ter lixo antes; {payload, end} ou null. Usado pelo sendCommandScan. */
export function findFrame(bytes, maxPayload = MAX_RESPONSE_SIZE) {
  for (let i = 0; i + 6 < bytes.length; i++) {
    const len = (bytes[i] << 8) | bytes[i + 1];
    if (len < 1 || len > maxPayload) continue;
    const end = i + 2 + len + 4;
    if (end > bytes.length) continue;
    const payload = bytes.slice(i + 2, i + 2 + len);
    const c = end - 4;
    const expected = ((bytes[c] << 24) | (bytes[c + 1] << 16) | (bytes[c + 2] << 8) | bytes[c + 3]) >>> 0;
    if ((crc32(payload) >>> 0) === expected) return { payload, end };
  }
  return null;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Consumo instantâneo em L/h, do mesmo jeito que o TunerStudio chega no
 * dele (duty × vazão do bico × nº de bicos), descontando o tempo morto:
 *   tempo útil do pulso = PW1 − injOpen × batCorrection  (corrections.cpp:
 *                         inj_opentime_uS = injOpen × batCorrection; o PW1
 *                         já vem com ele somado)
 *   pulsos/min por bico = nSquirts × rpm / 2 (4 tempos) ou × rpm (2 tempos)
 *   cc/min = bicos × vazão (cc/min) × tempo útil (min) × pulsos/min
 * cfg: { injFlowCcMin, injOpenRaw, nInjectors, twoStroke } — vazão vem das
 * Configurações do app (a Speeduino não guarda; no TunerStudio fica no
 * vehicle.properties). null se faltar algum dado. Bicos secundários
 * (staging) não entram. */
export function fuelFlowLph(d, cfg) {
  if (!cfg.injFlowCcMin || cfg.injOpenRaw == null || !cfg.nInjectors) return null;
  if (d.rpm == null || d.pw1Ms == null || !d.nSquirts) return null;
  if (d.rpm === 0) return 0;
  const openUs = cfg.injOpenRaw * (d.batCorrectionPct ?? 100);
  const effUs = Math.max(0, d.pw1Ms * 1000 - openUs);
  const pulsesPerMin = d.nSquirts * (cfg.twoStroke ? d.rpm : d.rpm / 2);
  const ccPerMin = cfg.nInjectors * cfg.injFlowCcMin * (effUs / 60e6) * pulsesPerMin;
  return (ccPerMin * 60) / 1000;
}

export class SpeeduinoManager {
  constructor() {
    this.session = new SerialSession();
    this.connected = false;
    // Relação estequiométrica configurada na tune — não é telemetria ao
    // vivo, é config; lida uma vez por conexão (readStoich) e reaproveitada
    // em todo readOutputChannels() daí em diante.
    this.stoich = null;
    this.flexEnabled = null;
    this.fanMode = null;
    this.injOpenRaw = null;
    this.twoStroke = null;
    this.nInjectors = null;
    this.vssMode = null;
    this.iacAlgorithm = null;
    this.iacMaxSteps = null;
    // Vazão do bico (cc/min) — das Configurações do app (calibrada no posto).
    this.injFlowCcMin = null;
  }

  /** port: porta já autorizada (reconexão); sem ela, abre o seletor
   * (bluetooth: o dos aparelhos pareados). */
  async connect(port = null, bluetooth = false) {
    await this.session.open(BAUD_RATE, /* sem filtro USB específico — mesmo VID/PID de qualquer Arduino Mega2560 */ undefined, port, bluetooth);
    this.connected = true;
    // Mega2560 reseta ao abrir a porta USB (DTR, mesmo comportamento do
    // TunerStudio) — espera o firmware terminar de subir. Pelo Bluetooth
    // (HC-05 na Serial0, slot da v0.4) não há DTR nem reset: a ECU já está
    // rodando, só um respiro pro link RFCOMM assentar.
    await this._sleep(this.session.bluetooth ? 300 : 2000);
  }

  /** Manda 'Q' e confere a assinatura "speeduino 202501" — chamar antes de
   * confiar em readOutputChannels(), pra garantir que o dispositivo
   * escolhido realmente responde como uma Speeduino. */
  async verifySignature() {
    if (!this.isConnected()) return false;
    const response = await this._sendCommand(new Uint8Array([0x51])); // 'Q'
    if (!response || response.length < 1 + EXPECTED_SIGNATURE.length) return false;
    if (response[0] !== SERIAL_RC_OK) return false;
    const sig = new TextDecoder('ascii').decode(response.slice(1, 1 + EXPECTED_SIGNATURE.length));
    return sig === EXPECTED_SIGNATURE;
  }

  /** Assinatura que a ECU informa ('Q'), sem comparar; null sem resposta. */
  async readSignature() {
    if (!this.isConnected()) return null;
    const r = await this._sendCommand(new Uint8Array([0x51]));
    if (!r || r.length < 2 || r[0] !== SERIAL_RC_OK) return null;
    return new TextDecoder('ascii').decode(r.slice(1)).replace(/\0+$/, '').trim();
  }

  /** Página inteira da tune (comando 'p' em pedaços). Lança se não vier. */
  async readPage(page, size) {
    const out = new Uint8Array(size);
    for (let off = 0; off < size; off += PAGE_CHUNK) {
      const n = Math.min(PAGE_CHUNK, size - off);
      const r = await this._sendCommand(new Uint8Array([
        0x70, TS_CAN_ID, page, off & 0xff, off >> 8, n & 0xff, n >> 8,
      ]), { maxResponse: PAGE_RESPONSE_MAX, timeoutMs: PAGE_TIMEOUT_MS });
      if (!r || r[0] !== SERIAL_RC_OK || r.length < 1 + n) throw new Error(`página ${page}: sem resposta lendo o byte ${off}`);
      out.set(r.subarray(1, 1 + n), off);
    }
    return out;
  }

  /** Escreve bytes na RAM da ECU (comando 'M' em pedaços) — ainda não grava
   * na EEPROM (burnPage). Lança se a ECU recusar. */
  async writePage(page, offset, bytes) {
    for (let k = 0; k < bytes.length; k += PAGE_CHUNK) {
      const chunk = bytes.subarray(k, Math.min(bytes.length, k + PAGE_CHUNK));
      const off = offset + k;
      const payload = new Uint8Array(7 + chunk.length);
      payload.set([0x4d, TS_CAN_ID, page, off & 0xff, off >> 8, chunk.length & 0xff, chunk.length >> 8]);
      payload.set(chunk, 7);
      const r = await this._sendCommand(payload, { timeoutMs: PAGE_TIMEOUT_MS });
      if (!r || r[0] !== SERIAL_RC_OK) {
        throw new Error(`página ${page}: a ECU recusou a escrita no byte ${off}${r ? ` (código ${r[0]})` : ' (sem resposta)'}`);
      }
    }
  }

  /** Grava a página da RAM na EEPROM ('b'). A ECU responde na hora; se
   * houve escrita há menos de 1s ela só marca "burn pendente" e grava logo
   * depois (burnPending nos dados ao vivo). */
  async burnPage(page) {
    const r = await this._sendCommand(new Uint8Array([0x62, TS_CAN_ID, page]), { timeoutMs: PAGE_TIMEOUT_MS });
    if (!r || r[0] !== SERIAL_RC_BURN_OK) throw new Error(`página ${page}: a ECU não confirmou a gravação`);
  }

  /** Lê um byte de uma página de configuração da tune (comando 'p' — mesmo
   * envelope do 'r', só trocando a tabela de output channels por número de
   * página). Usado só pra valores fixos que não saem no bloco ao vivo. */
  async _readPageByte(page, offset) {
    if (!this.isConnected()) return null;
    const payload = new Uint8Array([
      0x70, // 'p'
      TS_CAN_ID,
      page,
      offset & 0xff, (offset >> 8) & 0xff,
      1, 0, // length = 1 byte
    ]);
    const response = await this._sendCommand(payload);
    if (!response || response.length < 2 || response[0] !== SERIAL_RC_OK) return null;
    return response[1];
  }

  /** Página 1, offset 50 — conferido contra mainController.ini deste carro:
   * "stoich = scalar, U08, 50, ':1', 0.1". Chamar uma vez por conexão
   * (depois de verifySignature() confirmar que é mesmo a Speeduino). */
  async readStoich() {
    const raw = await this._readPageByte(1, 50);
    this.stoich = raw != null ? raw * 0.1 : null;
  }

  /** O que está habilitado na tune, pro painel não mostrar o que não existe
   * neste carro. Página 1 (configPage2 no firmware), conferido contra o .ini:
   *   flexEnabled = bits, U08, 38, [1:1]
   *   fanEnable   = bits, U08, 70, [3:4]  (0 = desligado, 1 = liga/desliga, 2 = PWM)
   * null = não deu pra ler (aí o painel mostra tudo, como antes). */
  async readConfig() {
    const b38 = await this._readPageByte(1, 38);
    const b70 = await this._readPageByte(1, 70);
    this.flexEnabled = b38 != null ? ((b38 >> 1) & 1) === 1 : null;
    this.fanMode = b70 != null ? (b70 >> 3) & 0x03 : null;

    // Consumo (precisa de VSS ligado e da injeção) — página 1:
    //   injOpen     = scalar, U08, 27, ×0.1 ms
    //   twoStroke   = bits, U08, 36, [2:2]
    //   nInjectors  = bits, U08, 37, [4:7]  (o índice já é a quantidade)
    //   vssMode     = bits, U08, 102, [0:1] (0 = desligado)
    const injOpen = await this._readPageByte(1, 27);
    const b36 = await this._readPageByte(1, 36);
    const b37 = await this._readPageByte(1, 37);
    const b102 = await this._readPageByte(1, 102);
    this.injOpenRaw = injOpen;
    this.twoStroke = b36 != null ? ((b36 >> 2) & 1) === 1 : null;
    this.nInjectors = b37 != null ? (b37 >> 4) & 0x0f : null;
    this.vssMode = b102 != null ? b102 & 0x03 : null;

    // Lenta: iacAlgorithm = bits, U08, 116, [0:2] na página 6 (0 = nenhuma,
    // 1 = liga/desliga, 2/3/6 = PWM, 4/5/7 = passo). iacMaxSteps = U08, 154,
    // ×3 na página 9: acima de 255 passos o canal idleLoad vem dividido por 2.
    const b116 = await this._readPageByte(6, 116);
    const maxSteps = await this._readPageByte(9, 154);
    this.iacAlgorithm = b116 != null ? b116 & 0x07 : null;
    this.iacMaxSteps = maxSteps != null ? maxSteps * 3 : null;
  }

  /** Lenta é por motor de passo (senão PWM, ou nenhuma/liga-desliga)? */
  iacIsStepper() {
    return [4, 5, 7].includes(this.iacAlgorithm);
  }

  /** Lê e decodifica o bloco de dados ao vivo inteiro (130 bytes). */
  async readOutputChannels() {
    const data = { timestamp: Date.now() };
    if (!this.isConnected()) return data;

    const payload = new Uint8Array([
      0x72, // 'r'
      TS_CAN_ID,
      OCH_TABLE_ID,
      0, 0, // offset = 0, little-endian
      OCH_BLOCK_SIZE & 0xff, (OCH_BLOCK_SIZE >> 8) & 0xff, // length, little-endian
    ]);
    let response = null;
    try {
      response = await this._sendCommand(payload);
    } catch (e) {
      // escrita falhou (porta caiu) — mesma coisa que timeout pra quem chama
      console.warn('[SPEEDUINO] leitura falhou:', e);
    }
    if (!response || response.length < 1 + OCH_BLOCK_SIZE || response[0] !== SERIAL_RC_OK) {
      return data;
    }
    this._parseBlock(response, data);
    return data;
  }

  // offset é relativo ao bloco de status (0-based); +1 pula o SERIAL_RC_OK.
  _u8(block, offset) {
    return block[offset + 1];
  }

  _s8(block, offset) {
    const v = block[offset + 1];
    return v > 127 ? v - 256 : v;
  }

  _u16le(block, offset) {
    return this._u8(block, offset) | (this._u8(block, offset + 1) << 8);
  }

  // short com sinal — necessário pra rpmDot/TPSdot/MAPdot, que ficam
  // negativos exatamente nos casos que importam (rotação caindo, vácuo
  // subindo, solta o acelerador de repente).
  _s16le(block, offset) {
    const v = this._u16le(block, offset);
    return v > 32767 ? v - 65536 : v;
  }

  /** Decodifica os campos usados a partir do bloco bruto — mesmos
   * offsets/escalas do SpeeduinoManager.java, conferidos contra
   * logger.cpp:getTSLogEntry e o .ini deste carro. */
  _parseBlock(block, data) {
    data.secl = this._u8(block, 0);
    // offsets 1, 2 e 16 — DFCOOn (bits, U08, 1, [4:4]), bloco de flags
    // "engine" (U08 offset 2), accelEnrich (scalar, U08, 16, escala 2.0).
    data.dfco = (this._u8(block, 1) >> 4) & 0x01;
    data.engineStatus = this._u8(block, 2);
    data.accelEnrichPct = this._u8(block, 16) * 2.0;
    data.mapKpa = this._u16le(block, 4);
    data.iatC = this._u8(block, 6) - 40;
    data.coolantC = this._u8(block, 7) - 40;
    data.batteryV = this._u8(block, 9) * 0.1;
    // syncLossCounter = U08, 3; egoCorrection/airCorrection/warmupEnrich =
    // U08, 11/12/13, % (100 = sem correção) — as parcelas do gammaEnrich.
    data.syncLossCount = this._u8(block, 3);
    data.egoCorrPct = this._u8(block, 11);
    data.airCorrPct = this._u8(block, 12);
    data.warmupPct = this._u8(block, 13);
    data.afrNative = this._u8(block, 10) * 0.1;
    data.rpm = this._u16le(block, 14);
    // gammaEnrich = scalar, U16, 17.
    data.gammaE = this._u16le(block, 17);
    data.ve1Pct = this._u8(block, 19);
    data.ve2Pct = this._u8(block, 20);
    data.afrTarget = this._u8(block, 21) * 0.1;
    data.lambdaTarget = this.stoich != null ? data.afrTarget / this.stoich : null;
    // Sonda da própria Speeduino (O2 primária) em lambda, como o TunerStudio
    // mostra: AFR / stoich. 0 = sem leitura.
    data.lambda = this.stoich && data.afrNative > 0 ? data.afrNative / this.stoich : null;
    // TPSdot = scalar, S16, 22.
    data.tpsDot = this._s16le(block, 22);
    data.advanceDeg = this._s8(block, 24);
    data.tpsPct = this._u8(block, 25) * 0.5;
    // tpsADC = U08, 74: sinal do sensor sem a calibração (0–255 = 0–5 V).
    data.tpsADC = this._u8(block, 74);
    // rpmDOT = scalar, S16, 33.
    data.rpmDot = this._s16le(block, 33);
    data.ethanolPct = this._u8(block, 35);
    data.baroKpa = this._u8(block, 41);
    // vss = scalar, U16, 104, "km/h" (0 se o carro não tem VSS configurado).
    data.vssKmh = this._u16le(block, 104);
    // gear = scalar, U08, 106 — marcha que a Speeduino deduz do VSS e das
    // relações km/h por 1000 rpm da tune (0 = parado ou não reconheceu).
    data.gear = this._u8(block, 106);
    // VSS na tune (vssMode ≠ 0, lido no readConfig) — o log só põe as colunas
    // de velocidade e marcha se tiver. null = ainda não deu pra ler.
    data.vssConfigured = this.vssMode != null ? this.vssMode !== 0 : null;
    // fuelTempRaw = U08, 116 (−40) e fuelTempCor = U08, 117 (%): temperatura
    // da gasolina pela largura do pulso do sensor flex Continental (1 ms =
    // −40 °C, 5 ms = 125 °C) e a correção da "Fuel Temp Correction". Só
    // existem com o flex ligado na tune; sem ele, null (o byte é lixo).
    data.fuelTempC = this.flexEnabled === true ? this._u8(block, 116) - 40 : null;
    data.fuelTempCorrPct = this.flexEnabled === true ? this._u8(block, 117) : null;
    // status4 = U08, 110; fanStatus = bits [3:3]. fanDuty = U08, 123, ×0.5 (só no modo PWM).
    data.fanOn = (this._u8(block, 110) >> 3) & 0x01;
    // BIT_STATUS4_BURNPENDING (4): gravação na EEPROM ainda por fazer.
    data.burnPending = (this._u8(block, 110) >> 4) & 0x01;
    data.fanDutyPct = this._u8(block, 123) * 0.5;
    // batCorrection = U08, 8 (%) — corrige o tempo de abertura do bico pela tensão.
    data.batCorrectionPct = this._u8(block, 8);
    // status3 = U08, 84; nSquirts = bits [5:7] — pulsos por ciclo que o firmware está usando.
    data.nSquirts = (this._u8(block, 84) >> 5) & 0x07;
    // idleLoad = U08, 38: % no PWM, passos no motor de passo (×2 se o
    // curso passa de 255 passos, mesma regra do .ini).
    const idleRaw = this._u8(block, 38);
    data.idleLoad = this.iacIsStepper() && this.iacMaxSteps > 255 ? idleRaw * 2 : idleRaw;
    data.pw1Ms = this._u16le(block, 76) * 0.001;
    data.pw2Ms = this._u16le(block, 78) * 0.001;
    data.dwellMs = this._u16le(block, 90) * 0.001;
    // MAPdot = scalar, S16, 93.
    data.mapDot = this._s16le(block, 93);
    data.advance1Deg = this._s8(block, 118);
    data.advance2Deg = this._s8(block, 119);
    // baroCorrection = scalar, U08, 101.
    data.baroCorrectionPct = this._u8(block, 101);
    // veCurr = scalar, U08, 102 — VE realmente usada no PW, não a leitura
    // crua da tabela (ve1Pct/ve2Pct).
    data.veCurr = this._u8(block, 102);
    data.fuelLph = fuelFlowLph(data, this);
  }

  /** Monta o envelope, envia, acumula a resposta até saber (pelos 2
   * primeiros bytes) quanto falta, e confere o CRC32. Retorna null em
   * timeout ou CRC inválido — mesmo contrato do sendCommand() original.
   *
   * Descarta qualquer byte parado no buffer antes de mandar (equivalente ao
   * drainBuffer do Android) — sem marcador de resync no protocolo, sobra de
   * uma troca anterior incompleta seria lida como início da próxima
   * resposta, corrompendo tudo dali em diante. */
  async _sendCommand(payload, { maxResponse = MAX_RESPONSE_SIZE, timeoutMs = READ_TIMEOUT_MS } = {}) {
    this.session.clearBytes();
    await this.session.write(this._wrapRequest(payload));

    const deadline = Date.now() + timeoutMs;

    await this.session.waitForBytes(2, timeoutMs);
    if (this.session.byteLength() < 2) return null; // timeout antes de saber o tamanho

    const header = this.session.peekBytes(2);
    const responseLength = (header[0] << 8) | header[1];
    const totalLength = 2 + responseLength + 4;
    if (totalLength > maxResponse) {
      console.warn(`[SPEEDUINO] resposta maior que o esperado (${totalLength} bytes) — ignorando`);
      this.session.clearBytes();
      return null;
    }

    const remaining = deadline - Date.now();
    if (remaining > 0) await this.session.waitForBytes(totalLength, remaining);
    if (this.session.byteLength() < totalLength) return null; // timeout

    const all = this.session.takeBytes(totalLength);
    const responsePayload = all.slice(2, 2 + responseLength);
    const expectedCrc = (all[2 + responseLength] << 24) | (all[2 + responseLength + 1] << 16) |
      (all[2 + responseLength + 2] << 8) | all[2 + responseLength + 3];
    const actualCrc = crc32(responsePayload);
    if ((actualCrc >>> 0) !== (expectedCrc >>> 0)) {
      console.warn('[SPEEDUINO] CRC da resposta não confere — ignorando pacote');
      return null;
    }
    return responsePayload;
  }

  /** Igual ao _sendCommand, mas acha o quadro da resposta no meio de lixo:
   * no comando 'Y' (BT_AT_CONFIG, btConfig.js) a Serial0 passa um tempo na
   * velocidade do módulo Bluetooth e o que vai pra ele chega aqui pela USB
   * antes da resposta de verdade. Só o CRC32 separa lixo de quadro.
   * timeoutMs: quanto o firmware pode demorar (espera + resposta do módulo). */
  async sendCommandScan(payload, timeoutMs) {
    this.session.clearBytes();
    await this.session.write(this._wrapRequest(payload));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const bytes = this.session.peekBytes(this.session.byteLength());
      const frame = findFrame(bytes);
      if (frame) {
        this.session.takeBytes(frame.end);
        return frame.payload;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      await this.session.waitForBytes(bytes.length + 1, Math.min(remaining, 200));
    }
  }

  _wrapRequest(payload) {
    const crcValue = crc32(payload);
    const out = new Uint8Array(2 + payload.length + 4);
    out[0] = (payload.length >> 8) & 0xff;
    out[1] = payload.length & 0xff;
    out.set(payload, 2);
    const base = 2 + payload.length;
    out[base] = (crcValue >> 24) & 0xff;
    out[base + 1] = (crcValue >> 16) & 0xff;
    out[base + 2] = (crcValue >> 8) & 0xff;
    out[base + 3] = crcValue & 0xff;
    return out;
  }

  async disconnect() {
    this.connected = false;
    await this.session.close();
  }

  isConnected() {
    return this.connected && this.session.isOpen();
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
