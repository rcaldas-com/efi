// Comunicação com o ELM327 via WebSerial. Sequência de inicialização, PIDs e
// conversões portados do Elm327Manager.java (app Android) — mesmos valores,
// pra manter os dois lados calibrados igual se um dia precisar comparar.
import { SerialSession } from './serial.js';

const BAUD_RATE = 38400;
const READ_TIMEOUT_MS = 400; // igual ao Android — respostas rápidas, ATST0A já limita o ELM327 a ~40ms por tentativa

// CH340, FTDI, CP2102, Prolific — mesma lista do device_filter.xml do app
// Android (clones de ELM327 USB mais comuns).
export const ELM327_USB_FILTERS = [
  { usbVendorId: 0x1a86, usbProductId: 0x7523 }, // CH340
  { usbVendorId: 0x0403, usbProductId: 0x6001 }, // FTDI
  { usbVendorId: 0x10c4, usbProductId: 0xea60 }, // CP2102 (Silicon Labs)
  { usbVendorId: 0x067b, usbProductId: 0x2303 }, // Prolific PL2303
];

const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

// PIDs do modo 01 que o app lê de qualquer carro (SAE J1979), com a fórmula
// padrão. Os nomes dos campos são os mesmos dos dados da Speeduino
// (speeduino.js) sempre que o significado bate — o painel e o log usam um ou
// outro sem saber de onde veio. `ms` é o intervalo desejado entre leituras:
// o que muda rápido (rotação, MAP, TPS) vem antes do que muda devagar.
export const OBD_PIDS = [
  { pid: 0x0C, key: 'rpm', n: 2, ms: 150, f: (a, b) => Math.floor((256 * a + b) / 4) },
  { pid: 0x0B, key: 'mapKpa', n: 1, ms: 200, f: (a) => a },
  { pid: 0x11, key: 'tpsPct', n: 1, ms: 200, f: (a) => (a * 100) / 255 },
  { pid: 0x0D, key: 'vssKmh', n: 1, ms: 300, f: (a) => a },
  { pid: 0x0E, key: 'advanceDeg', n: 1, ms: 300, f: (a) => a / 2 - 64 },
  { pid: 0x04, key: 'loadPct', n: 1, ms: 400, f: (a) => (a * 100) / 255 },
  { pid: 0x10, key: 'mafGs', n: 2, ms: 400, f: (a, b) => (256 * a + b) / 100 },
  { pid: 0x06, key: 'stftPct', n: 1, ms: 400, f: (a) => ((a - 128) * 100) / 128 },
  { pid: 0x44, key: 'lambdaTarget', n: 2, ms: 500, f: (a, b) => (2 * (256 * a + b)) / 65536 },
  { pid: 0x5E, key: 'fuelRateLph', n: 2, ms: 500, f: (a, b) => (256 * a + b) / 20 },
  { pid: 0x05, key: 'coolantC', n: 1, ms: 2000, f: (a) => a - 40 },
  { pid: 0x0F, key: 'iatC', n: 1, ms: 2000, f: (a) => a - 40 },
  { pid: 0x07, key: 'ltftPct', n: 1, ms: 3000, f: (a) => ((a - 128) * 100) / 128 },
  { pid: 0x33, key: 'baroKpa', n: 1, ms: 10000, f: (a) => a },
  { pid: 0x52, key: 'ethanolPct', n: 1, ms: 10000, f: (a) => (a * 100) / 255 },
];

/** Bitmap de "PIDs suportados" (resposta de 0100/0120/0140…): pode vir de
 * mais de uma ECU (motor e câmbio), uma linha cada — junta todas. */
export function parseSupported(resp, base) {
  const out = new Set();
  if (!resp) return out;
  const re = new RegExp(`41${hex2(base)}([0-9A-F]{8})`, 'g');
  for (const m of resp.matchAll(re)) {
    const bits = parseInt(m[1], 16) >>> 0;
    for (let i = 0; i < 32; i++) {
      if (bits & (2 ** (31 - i))) out.add(base + 1 + i);
    }
  }
  return out;
}

/** Bytes de dado da resposta de um PID (sem o 41XX), ou null. */
export function pidBytes(resp, pid, n) {
  if (!resp) return null;
  const m = resp.match(new RegExp(`41${hex2(pid)}((?:[0-9A-F]{2}){${n}})`));
  if (!m) return null;
  const out = [];
  for (let i = 0; i < n; i++) out.push(parseInt(m[1].substr(i * 2, 2), 16));
  return out;
}

/** Sondas antes do catalisador (banco 1 e banco 2), do melhor tipo que o
 * carro tem: wideband por corrente (0x34+, a do Omega 3.6), wideband por
 * tensão (0x24+) ou sonda comum (0x14+, tensão e trim). O índice do banco 2
 * depende do mapa de sondas: 0x13 (2 bancos × 4) → índice 4; 0x1D (4 × 2) →
 * índice 2. Sem a lista de suportados (carro que não responde 0100), fica
 * o que o app sempre leu: 0x34 e 0x38. */
export function pickO2Sensors(supported) {
  if (!supported) return [{ pid: 0x34, kind: 'current' }, { pid: 0x38, kind: 'current' }];
  const b2 = supported.has(0x1D) ? 2 : 4;
  const pick = (i) => {
    if (supported.has(0x34 + i)) return { pid: 0x34 + i, kind: 'current' };
    if (supported.has(0x24 + i)) return { pid: 0x24 + i, kind: 'ratio' };
    if (supported.has(0x14 + i)) return { pid: 0x14 + i, kind: 'narrow' };
    return null;
  };
  return [pick(0), pick(b2)];
}

export class Elm327Manager {
  constructor() {
    this.session = new SerialSession();
    this.connected = false;
    // PIDs do modo 01 que o carro diz ter (null = não respondeu a 0100).
    this.supported = null;
    this.protocol = null;
    this.o2 = pickO2Sensors(null);
  }

  /** port: porta já autorizada (reconexão); sem ela, abre o seletor. */
  async connect(port = null, bluetooth = false) {
    await this.session.open(BAUD_RATE, ELM327_USB_FILTERS, port, bluetooth);
    this.connected = true;
    try {
      await this._init();
    } catch (e) {
      this.connected = false;
      await this.session.close();
      throw e;
    }
  }

  async _init() {
    await this.session.write('ATZ\r'); // reset
    await this._sleep(1500);
    this.session.clearBytes();

    await this._cmd('ATE0');   // echo off
    await this._cmd('ATL0');   // linefeeds off
    await this._cmd('ATS0');   // spaces off (respostas mais compactas)
    await this._cmd('ATH0');   // headers off
    await this._cmd('ATAT2');  // adaptive timing agressivo
    await this._cmd('ATST0A'); // timeout curto (10 * 4ms)
    await this._cmd('ATSP0');  // protocolo automático
    await this._cmd('0100');   // warm-up — primeira consulta real costuma demorar mais

    await this.detect();
    console.log('[ELM327] inicializado (modo rápido)', this.protocol, this.supportedList());
  }

  /** Lê os bitmaps de PIDs suportados (0100, 0120, 0140, 0160 — cada um diz
   * se o próximo existe) e escolhe as sondas. */
  async detect() {
    let supported = null;
    for (const base of [0x00, 0x20, 0x40, 0x60]) {
      if (base && !supported?.has(base)) break;
      const got = parseSupported(await this.queryPid(`01${hex2(base)}`), base);
      if (!got.size) break;
      supported = new Set([...(supported ?? []), ...got]);
    }
    this.supported = supported;
    this.o2 = pickO2Sensors(supported);
    try {
      this.protocol = (await this._cmd('ATDPN')).replace(/[\r\n>\s]/g, '') || null;
    } catch { this.protocol = null; }
  }

  /** Lista legível dos PIDs suportados ("0C 0D 11 …"), pro menu. */
  supportedList() {
    return this.supported ? [...this.supported].sort((a, b) => a - b).map(hex2).join(' ') : null;
  }

  /** Tem o PID? (sem a lista, tenta: o carro responde NO DATA se não tiver.) */
  has(pid) {
    return this.supported ? this.supported.has(pid) : true;
  }

  /** Um PID da tabela OBD_PIDS → valor já convertido, ou null. */
  async readPid(def) {
    const b = pidBytes(await this.queryPid(`01${hex2(def.pid)}`), def.pid, def.n);
    return b ? def.f(...b) : null;
  }

  /** Uma sonda (de pickO2Sensors) → { lambda, current, volts, stft }. */
  async readO2(sensor) {
    const out = { lambda: null, current: null, volts: null, stft: null };
    if (!sensor) return out;
    const b = pidBytes(await this.queryPid(`01${hex2(sensor.pid)}`), sensor.pid, sensor.kind === 'narrow' ? 2 : 4);
    if (!b) return out;
    if (sensor.kind === 'narrow') {
      out.volts = b[0] / 200;
      if (b[1] !== 0xFF) out.stft = ((b[1] - 128) * 100) / 128;
    } else if (sensor.kind === 'ratio') {
      out.lambda = (2 * (256 * b[0] + b[1])) / 65536;
      out.volts = (8 * (256 * b[2] + b[3])) / 65536;
    } else {
      // Corrente: mesma conversão mA→lambda do Android (não os bytes A/B).
      out.current = (256 * b[2] + b[3]) / 256 - 128;
      out.lambda = out.current <= 0 ? 1.0 + out.current * 0.25 : 1.0 + out.current * 0.5;
    }
    return out;
  }

  async _cmd(cmd) {
    await this.session.write(cmd + '\r');
    return this.session.readUntil('>', READ_TIMEOUT_MS);
  }

  /** Envia um PID e devolve a resposta limpa (maiúscula, sem \r\n espaço >),
   * ou null se vier erro/sem dado — mesmo contrato do queryPid() original. */
  async queryPid(pid) {
    try {
      const raw = await this._cmd(pid);
      const cleaned = raw.replace(/[\r\n>\s]/g, '').toUpperCase();
      if (!cleaned) return null;
      if (cleaned.includes('NODATA') || cleaned.includes('ERROR') ||
          cleaned.includes('UNABLE') || cleaned.includes('?')) {
        return null;
      }
      return cleaned;
    } catch (e) {
      console.warn(`[ELM327] query ${pid} falhou:`, e);
      return null;
    }
  }

  /** Lê só os dois PIDs de lambda wideband (0134 banco 1, 0138 banco 2) —
   * nenhum outro PID nessa chamada, pra máxima taxa: qualquer PID a mais
   * nessa porta serial única derruba a frequência de todos (mesmo motivo do
   * Android). */
  async readLambdaData() {
    const data = {
      o2s1Current: null, o2s1Lambda: null,
      o2s5Current: null, o2s5Lambda: null,
      timestamp: Date.now(),
    };
    if (!this.connected) return data;

    const r1 = await this.queryPid('0134');
    const p1 = this._parseWidebandO2(r1, '4134');
    if (p1) { data.o2s1Current = p1.current; data.o2s1Lambda = p1.lambda; }

    const r5 = await this.queryPid('0138');
    const p5 = this._parseWidebandO2(r5, '4138');
    if (p5) { data.o2s5Current = p5.current; data.o2s5Lambda = p5.lambda; }

    return data;
  }

  // Formato da resposta (sem espaços, headers já desligados): 4134AABBCCDD.
  // Bytes A/B (razão de equivalência comandada) não são usados aqui, mesmo
  // comportamento do Android original — só C/D (corrente) importam.
  _parseWidebandO2(resp, prefix) {
    if (!resp || resp.length < 12) return null;
    const hex = resp.replace(prefix, '').trim();
    if (hex.length < 8) return null;
    const c = parseInt(hex.substring(4, 6), 16);
    const d = parseInt(hex.substring(6, 8), 16);
    const current = ((256 * c + d) / 256) - 128;
    // Conversão mA→lambda igual ao Android e ao script Python original.
    const lambda = current <= 0 ? 1.0 + current * 0.25 : 1.0 + current * 0.5;
    return { current, lambda };
  }

  /** Lê RPM/água/ar-admissão/velocidade/bateria — chamado só quando a tela
   * de dashboard está ativa (fora dela, o loop de poll nem chama isso, pra
   * não disputar banda com os PIDs de lambda). */
  async readDashboardData() {
    const data = {
      rpm: null, coolantTemp: null, intakeAirTemp: null, speed: null,
      batteryVoltage: null, timestamp: Date.now(),
    };
    if (!this.connected) return data;

    const rpmResp = await this.queryPid('010C');
    if (rpmResp) {
      const hex = rpmResp.replace(/^.*410C/, '');
      if (hex.length >= 4) {
        const a = parseInt(hex.substring(0, 2), 16);
        const b = parseInt(hex.substring(2, 4), 16);
        data.rpm = Math.floor((256 * a + b) / 4);
      }
    }

    data.coolantTemp = await this.readCoolantTemp();

    const iatResp = await this.queryPid('010F');
    if (iatResp) {
      const hex = iatResp.replace(/^.*410F/, '');
      if (hex.length >= 2) data.intakeAirTemp = parseInt(hex.substring(0, 2), 16) - 40;
    }

    const speedResp = await this.queryPid('010D');
    if (speedResp) {
      const hex = speedResp.replace(/^.*410D/, '');
      if (hex.length >= 2) data.speed = parseInt(hex.substring(0, 2), 16);
    }

    data.batteryVoltage = await this.readBatteryVoltage();

    return data;
  }

  /** Só a temperatura do líquido de arrefecimento (PID 0105, 1 byte) —
   * consulta única e rápida, chamada em baixa frequência na tela de lambda
   * (junto da voltagem) pra manter os alertas vivos independente da tela. */
  async readCoolantTemp() {
    if (!this.connected) return null;
    const resp = await this.queryPid('0105');
    if (!resp) return null;
    const hex = resp.replace(/^.*4105/, '');
    if (hex.length < 2) return null;
    return parseInt(hex.substring(0, 2), 16) - 40;
  }

  /** Comando local do adaptador (não consulta a ECU) — leve, pode ser
   * chamado em baixa frequência sem prejudicar a taxa de lambda. */
  async readBatteryVoltage() {
    if (!this.connected) return null;
    try {
      const raw = await this._cmd('ATRV');
      const cleaned = raw.replace(/[\r\n>\s]/g, '').toUpperCase().replace('V', '');
      if (!cleaned) return null;
      const v = parseFloat(cleaned);
      return Number.isNaN(v) ? null : v;
    } catch (e) {
      console.warn('[ELM327] ATRV falhou:', e);
      return null;
    }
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
