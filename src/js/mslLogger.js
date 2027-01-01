// Grava um log .msl (formato TunerStudio) combinando duas fontes que
// atualizam em ritmos independentes — porte de MslLogger.java, mesmas
// colunas, mesma ordem, mesmo motivo de cada uma (ver o Javadoc da classe
// Java pro raciocínio completo: por que Lambda Target em vez de AFR, por que
// VE _Current em vez da leitura crua da tabela, por que baro entra, por que
// ponto de ignição NÃO entra aqui).
//
// RPMdot/MAPdot/TPSdot/DFCO/Engine Status/Accel Enrich ficam no fim da
// lista, depois de Ethanol — mesmo motivo do original: preserva a posição
// das colunas já existentes pra qualquer análise por nome de coluna (não por
// posição) continuar funcionando em cima de logs novos.
//
// Sem java.io aqui — o navegador não tem sistema de arquivos direto. No
// computador: File System Access API (showSaveFilePicker + stream
// gravável), o arquivo vai direto pra pasta escolhida. No celular essa API
// não existe: grava no armazenamento privado do site (DeviceSink, abaixo) e
// baixa o arquivo ao parar.
import { diag, withTimeout } from './diag.js';

const TICK_MS = 100; // 10Hz, igual ao Android
const SPEEDUINO_STALE_MS = 1000; // leitura mais velha que isso não vai pro log

// No celular o log vai pro armazenamento do site (OPFS) a cada FLUSH_MS (1s), não
// só no fim: a aba pode morrer no meio (bateria, celular matou o Chrome) e o
// que já foi gravado continua lá pra baixar depois — o mesmo motivo do
// fsync periódico do MslLogger.java.
const FLUSH_MS = 1000;
const DEVICE_LOG_DIR = 'logs';

// Nomes batidos contra um log .msl exportado direto do TunerStudio (sem
// nosso app, carro só com Speeduino) — a maioria já era igual, só
// GammaE/RPMdot/TPSdot/Engine Status/Baro Correction tinham grafia própria
// daqui; trocados pra bater com o nome padrão do TunerStudio (ver
// CLAUDE.md). Lambda2 fica de exceção — não existe no log padrão, é
// específico deste carro (sonda 1 com problema).
const COLUMN_NAMES = [
  'Time', 'RPM', 'MAP', 'TPS', 'CLT', 'IAT', 'Baro Pressure', 'Gbaro',
  'VE _Current', 'Gammae', 'Lambda Target', 'Lambda', 'Lambda2', 'Ethanol',
  'rpm/s', 'MAPdot', 'TPS DOT', 'DFCO', 'Engine', 'Accel Enrich',
  // Mesmo nome do TunerStudio ([Datalog] do .ini): passos ou %, conforme a válvula.
  'IAC value',
  // Análise de mistura por célula e teste do BARO_LOAD_WEIGHT: Gair/Gwarm/Gego
  // separam as correções dentro do Gammae, PW e bateria conferem o
  // combustível comandado, Sync Loss # mostra falha de rotação. Advance
  // _Current é o avanço que a Speeduino comanda — não contradiz o "sem ponto
  // de ignição" do MslLogger.java, que é sobre o recuo da ECU original lido
  // pelo OBD2 (KnockWatch, só faz sentido ao vivo). Nomes como o TunerStudio
  // grava no .msl (o .ini diz "Advance (Current)"; o .msl sai "_Current",
  // igual ao VE), conferidos num log real do Omega 2.2.
  'Gair', 'Gwarm', 'Gego', 'PW', 'Battery V', 'Sync Loss #', 'Advance _Current',
  // Velocidade e marcha (nomes do [Datalog] do .ini): marcam engarrafamento,
  // parada e estrada no log, pra separar o estado térmico do motor (ver
  // estado_termico.py no obd2). Só com VSS na tune.
  'Wheel Speed (kph)', 'Gear',
  // Temperatura da gasolina e a correção por ela (sensor flex Continental,
  // pela largura do pulso). Só com o flex ligado na tune.
  'Fuel Temp', 'GfuelTemp',
  // Só do OBD2 (carro com a injeção original, sem Speeduino): trims de
  // combustível, carga, MAF, tensão da sonda comum e vazão de combustível.
  // Cada uma só entra se o carro tem o PID.
  'STFT', 'LTFT', 'Engine Load', 'MAF', 'O2 Volts', 'O2 Volts 2', 'Fuel Rate',
];
// Colunas que só entram no arquivo em certos casos, decididos no início do
// log (cabeçalho e linhas têm de ter as mesmas colunas até o fim):
// - Lambda2 é a 2ª sonda do OBD2 (banco 2): só se ela estiver lendo quando o
//   log começa. Coluna vazia em todo o arquivo travava leitor de análise, e o
//   ve_filter.py escolhe Lambda2 como referência só por ela existir no
//   cabeçalho — no Omega 2.2 (sem OBD2) ele pegaria a vazia.
// - Velocidade e marcha: só se a tune tem VSS ou a velocidade vem do GPS/OBD2 (na dúvida, com a ECU ainda não
//   conectada, entram — zero não trava leitor, vazio travava).
// - Fuel Temp/GfuelTemp: só com o flex ligado na tune.
const LAMBDA2_COL = 12;
const col = (n) => COLUMN_NAMES.indexOf(n);
const VSS_COLS = [col('Wheel Speed (kph)'), col('Gear')];
const FUEL_TEMP_COLS = [col('Fuel Temp'), col('GfuelTemp')];
// Colunas que também saem do OBD2 (mesmo significado; campo do ObdPoller).
// Com Speeduino vale a Speeduino; sem ela, o OBD2. Lambda/Lambda2 têm regra
// própria (a sonda do OBD2 vem antes, ver _writeRow).
const OBD_SHARED = {
  [col('RPM')]: 'rpm', [col('MAP')]: 'mapKpa', [col('TPS')]: 'tpsPct',
  [col('CLT')]: 'coolantC', [col('IAT')]: 'iatC', [col('Baro Pressure')]: 'baroKpa',
  [col('Lambda Target')]: 'lambdaTarget', [col('Lambda')]: 'lambda', [col('Ethanol')]: 'ethanolPct',
  [col('Battery V')]: 'batteryV', [col('Advance _Current')]: 'advanceDeg',
  [col('Wheel Speed (kph)')]: 'vssKmh',
};
// Só do OBD2.
const OBD_ONLY = {
  [col('STFT')]: 'stftPct', [col('LTFT')]: 'ltftPct', [col('Engine Load')]: 'loadPct',
  [col('MAF')]: 'mafGs', [col('O2 Volts')]: 'o2V', [col('O2 Volts 2')]: 'o2V2',
  [col('Fuel Rate')]: 'fuelRateLph',
};
const OBD_STALE_MS = 1000; // dado do OBD2 mais velho que isso: linha sem ele
const COLUMN_UNITS = [
  's', 'rpm', 'kpa', '%', '', '', 'kpa', '%',
  '%', '%', 'O2', 'O2', 'O2', '%',
  'rpm/s', 'kpa/s', '%/s', '', 'bits', '%',
  '',
  '%', '%', '%', 'ms', 'V', '', 'deg',
  'km/h', '',
  'C', '%',
  '%', '%', '%', 'g/s', 'V', 'V', 'L/h',
];

/** Baixa um arquivo pelo navegador (no Android cai em Downloads). Tipo
 * próprio de propósito: com text/plain o Android renomeia pra .msl.txt, e
 * application/octet-stream também — o Chrome do Android "remapeia" tipo
 * genérico e acabou em text/plain (visto num celular real). Tipo
 * específico que o Android não conhece fica como veio, e o nome também. */
export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/x-msl' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Cópia em memória antes de baixar: o arquivo do OPFS é um blob ligado ao
 * disco, e baixar direto dele não é garantido no Chrome do Android. */
async function memoryCopy(file) {
  return new Blob([await file.arrayBuffer()]);
}

async function deviceLogDir(create) {
  if (!navigator.storage?.getDirectory) return null;
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DEVICE_LOG_DIR, { create });
}

/** Logs gravados no aparelho (os que ainda não foram apagados), do mais
 * novo pro mais velho: [{ name, size }]. */
export async function listDeviceLogs() {
  try {
    const dir = await deviceLogDir(false);
    if (!dir) return [];
    const out = [];
    for await (const handle of dir.values()) {
      if (handle.kind !== 'file') continue;
      const file = await handle.getFile();
      out.push({ name: handle.name, size: file.size });
    }
    return out.sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return []; // pasta ainda não existe
  }
}

export async function downloadDeviceLog(name) {
  const dir = await deviceLogDir(false);
  const file = await (await dir.getFileHandle(name)).getFile();
  downloadBlob(await memoryCopy(file), name);
}

/** Tamanho de um log do aparelho; null se não existe. */
export async function deviceLogSize(name) {
  try {
    const dir = await deviceLogDir(false);
    return (await (await dir.getFileHandle(name)).getFile()).size;
  } catch {
    return null;
  }
}

export async function deleteDeviceLog(name) {
  const dir = await deviceLogDir(false);
  await dir.removeEntry(name);
}

// Sem resposta do worker nesse tempo = desiste (worker que não carregou ou
// morreu não manda nada: antes a retomada ficava esperando pra sempre, log
// parado e sem aviso).
const WORKER_TIMEOUT_MS = 6000;

/** Arquivo do OPFS escrito pelo logWorker.js (createSyncAccessHandle). */
class WorkerFile {
  static async open(dirName, name) {
    const f = new WorkerFile();
    try {
      f.initialSize = await f._call({ op: 'open', dir: dirName, name });
      return f;
    } catch (e) {
      f.worker.terminate();
      throw e;
    }
  }

  constructor() {
    this.worker = new Worker(new URL('./logWorker.js', import.meta.url));
    this.seq = 0;
    this.waiting = new Map();
    this.worker.onmessage = ({ data }) => {
      const p = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if (data.ok) p?.resolve(data.size);
      else p?.reject(new Error(data.error));
    };
    // Script que não carregou (rede/cache) ou erro solto no worker: sem isso
    // as promessas pendentes nunca terminavam.
    this.worker.onerror = (ev) => {
      ev.preventDefault?.();
      this._failAll(new Error(`worker do log: ${ev.message || 'não carregou'}`));
    };
  }

  _failAll(err) {
    const pending = [...this.waiting.values()];
    this.waiting.clear();
    for (const p of pending) p.reject(err);
  }

  _call(msg) {
    const id = ++this.seq;
    const p = new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...msg });
    });
    return withTimeout(p, WORKER_TIMEOUT_MS, `log ${msg.op}`).catch((e) => {
      this.waiting.delete(id);
      throw e;
    });
  }

  /** Devolve o tamanho do arquivo depois de gravar. */
  append(text) { return this._call({ op: 'append', text }); }

  async close() {
    try { await this._call({ op: 'close' }); } finally { this.worker.terminate(); }
  }
}

/** Destino do log no celular: arquivo no armazenamento privado do site,
 * acrescentado a cada FLUSH_MS. Escrita pelo worker (createSyncAccessHandle,
 * o que o Chrome do Android tem); sem ele, createWritable (computador sem
 * showSaveFilePicker); sem os dois, só em memória (perde o log se a aba
 * morrer, mas ainda grava). */
export class DeviceSink {
  /** resume: continuar um arquivo que já existe (Android fechou o app). Aí
   * tenta o worker algumas vezes (a trava do arquivo da página morta pode
   * demorar a soltar) e, caindo pra memória, NÃO apaga o arquivo. */
  static async create(name, { resume = false } = {}) {
    const sink = new DeviceSink(name);
    await sink._init(resume);
    return sink;
  }

  constructor(name) {
    this.name = name;
    this.file = null;     // WorkerFile
    this.handle = null;   // FileSystemFileHandle (createWritable)
    this.memory = null;
    this.mode = null;     // 'worker' | 'writable' | 'memory'
    this.pending = [];
    this.timer = null;
    this.chain = Promise.resolve();
    this.bytes = 0;
    // Tamanho do arquivo depois do último flush que deu certo (o app guarda
    // no localStorage: se o Android matar o app, a reabertura confere).
    this.size = 0;
    this.onFlushed = null;
    // Falha de gravação (texto curto) — o app mostra; antes só ia pro console
    // e o arquivo ficava em 0 bytes sem ninguém saber.
    this.onError = null;
    this._failures = 0;
  }

  async _openWorker(attempts) {
    let last;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 1500));
      try {
        const f = await WorkerFile.open(DEVICE_LOG_DIR, this.name);
        diag(`log: arquivo ${this.name} aberto (${f.initialSize ?? '?'} bytes)${i ? `, tentativa ${i + 1}` : ''}`);
        return f;
      } catch (e) {
        last = e;
        diag(`log: abrir ${this.name} falhou (tentativa ${i + 1}): ${e.message}`);
      }
    }
    throw last;
  }

  async _init(resume = false) {
    try {
      this.file = await this._openWorker(resume ? 4 : 1);
      this.size = this.file.initialSize ?? 0;
      this.mode = 'worker';
    } catch (e) {
      console.warn('[MSL] sem createSyncAccessHandle, tentando createWritable:', e);
      try {
        const dir = await deviceLogDir(true);
        this.handle = await dir.getFileHandle(this.name, { create: true });
        // Testa a escrita já aqui: melhor cair pra memória agora do que
        // descobrir no primeiro flush, com linhas já perdidas.
        // keepExistingData: na retomada o arquivo já tem o log — um
        // createWritable() sem isso zeraria o arquivo ao fechar.
        await (await this.handle.createWritable({ keepExistingData: true })).close();
        this.mode = 'writable';
      } catch (e2) {
        console.warn('[MSL] sem armazenamento do site, log só em memória:', e2);
        diag(`log: sem gravar no aparelho, só memória: ${e2.message}`);
        // Não deixa um arquivo vazio na lista — mas na retomada o arquivo é o
        // log já gravado: apagar perdia tudo (era o que esta linha fazia).
        if (this.handle && !resume) await (await deviceLogDir(false))?.removeEntry(this.name).catch(() => {});
        this.handle = null;
        this.memory = [];
        this.mode = 'memory';
      }
    }
    // Pede pro navegador não limpar o armazenamento do site sozinho.
    if (this.mode !== 'memory') navigator.storage.persist?.().catch(() => {});
    this.timer = setInterval(() => this._flush(), FLUSH_MS);
  }

  write(text) {
    this.bytes += text.length;
    if (this.memory) this.memory.push(text);
    else this.pending.push(text);
  }

  _flush() {
    this.chain = this.chain
      .then(async () => {
        if (this.pending.length === 0) return;
        if (!this.file && this.mode === 'worker') await this._reopen();
        const data = this.pending.join('');
        this.pending = [];
        try {
          if (this.file) {
            this.size = await this.file.append(data);
          } else if (this.handle) {
            const size = (await this.handle.getFile()).size;
            const w = await this.handle.createWritable({ keepExistingData: true });
            await w.write({ type: 'write', position: size, data });
            await w.close();
            this.size = (await this.handle.getFile()).size;
          } else {
            this.pending.unshift(data); // worker caído, reabre na próxima
            return;
          }
        } catch (e) {
          // Devolve pra fila: tenta de novo no próximo flush em vez de perder.
          this.pending.unshift(data);
          throw e;
        }
        if (this._failures) diag(`log: gravação voltou depois de ${this._failures} falha(s)`);
        this._failures = 0;
        this.onFlushed?.(this.size);
      })
      .catch((e) => {
        console.warn('[MSL] erro ao gravar no aparelho:', e);
        this._failures++;
        if (this._failures === 1 || this._failures % 30 === 0) {
          diag(`log: erro ao gravar (${this._failures}×): ${e.message}`);
          this.onError?.(e.message);
        }
        // Worker que parou de responder: descarta e abre outro.
        if (this.file && this._failures >= 3) {
          this.file.worker.terminate();
          this.file = null;
        }
      });
    return this.chain;
  }

  async _reopen() {
    try {
      this.file = await WorkerFile.open(DEVICE_LOG_DIR, this.name);
      diag(`log: worker reaberto (${this.file.initialSize ?? '?'} bytes)`);
    } catch (e) {
      this.file = null;
      throw e;
    }
  }

  async close() {
    clearInterval(this.timer);
    await this._flush();
    if (this.file) {
      await this.file.close().catch((e) => diag(`log: fechar falhou: ${e.message}`));
      this.file = null;
    }
    if (!this.memory && !this.handle) {
      const dir = await deviceLogDir(false);
      this.handle = await dir.getFileHandle(this.name);
    }
    // O que não conseguiu ir pro arquivo (gravação falhando) vai junto no
    // download, no fim.
    const blob = this.memory
      ? new Blob(this.memory)
      : new Blob([await memoryCopy(await this.handle.getFile()), ...this.pending]);
    if (this.pending.length) diag(`log: ${this.pending.join('').length} bytes não gravados foram só pro download`);
    downloadBlob(blob, this.name);
  }
}

export class MslLogger {
  constructor() {
    this._writable = null;
    this._deviceSink = null;
    this._recording = false;
    this._paused = false;
    this._startTime = 0;
    this._timer = null;
    // Linhas de dado gravadas (o diagnóstico de segundo plano compara com o tempo).
    this.rowCount = 0;
    this._name = null;
    this._withLambda2 = true;
    this._pausedMs = 0;
    this._pauseStart = null;
    // Chamado a cada flush gravado no aparelho, com o tamanho do arquivo.
    this.onFlushed = null;
    // Chamado quando a gravação no aparelho falha (mensagem curta).
    this.onError = null;

    // Última leitura conhecida de cada fonte — atualizada pelos loops de
    // poll do ELM327 e da Speeduino, lida só pelo tick. Sem necessidade de
    // lock (JS é single-threaded); mesmo papel do `volatile` no Android.
    this._lambda1 = null;
    this._lambda2 = null;
    this._speeduinoData = null;
    this._obd = null;
    // Campos que o OBD2 lê neste carro (ObdPoller.keys()), pra decidir as
    // colunas no início do log; null = sem OBD2 conectado.
    this._obdKeys = null;

    // Encadeia os writes — createWritable() não garante ordem entre
    // chamadas concorrentes de write(), e um tick pode disparar antes do
    // anterior terminar de gravar (I/O do disco pode ser mais lento que
    // 100ms num caso ruim).
    this._rowQueue = Promise.resolve();
  }

  /** Chamado pelo loop de poll do ELM327 sempre que lê lambda — enquanto
   * grava, isso deve acontecer toda volta do loop não importa a tela ativa,
   * já que é a única fonte que existe (ver app.js). */
  updateObd2Lambda(bank1, bank2) {
    this._lambda1 = bank1;
    this._lambda2 = bank2;
  }

  /** Chamado pelo loop do OBD2 a cada volta, com o ObdPoller.snapshot()
   * (campos com o nome da Speeduino, mais trims/MAF/sonda comum). */
  updateObd(data) {
    this._obd = data;
    this.updateObd2Lambda(data?.lambda ?? null, data?.lambda2 ?? null);
  }

  /** Quais campos o OBD2 lê neste carro (null = OBD2 desconectado). */
  setObdKeys(keys) {
    this._obdKeys = keys ? [...keys] : null;
  }

  /** Chamado pelo loop de poll da Speeduino a cada leitura. */
  updateSpeeduino(data) {
    this._speeduinoData = data;
  }

  isRecording() {
    return this._recording;
  }

  /** Grava já o que está pendente (celular) — chamado quando a aba sai da
   * frente: se o Android matar a aba em segundo plano, perde-se só o que veio
   * depois disso, não os últimos 5s. */
  flush() {
    return this._deviceSink ? this._deviceSink._flush() : Promise.resolve();
  }

  /** Onde o log do celular está indo: 'worker' | 'writable' | 'memory'
   * (null no computador, que grava no arquivo escolhido). */
  storageMode() {
    return this._deviceSink?.mode ?? null;
  }

  isPaused() {
    return this._paused;
  }

  /** Tempo gravado, sem as pausas (o contador da tela para na pausa). O
   * Time do arquivo é outra coisa: conta do início, pausas incluídas. */
  elapsedMs() {
    if (!this._recording) return 0;
    const now = Date.now();
    const pausaAtual = this._paused && this._pauseStart ? now - this._pauseStart : 0;
    return now - this._startTime - this._pausedMs - pausaAtual;
  }

  /** Pausa sem fechar o arquivo — o Time (relógio desde o start) continua
   * correndo, então uma pausa aparece no .msl como um salto no tempo entre
   * duas linhas, não como se o trecho nunca tivesse acontecido. Sem efeito
   * se não estiver gravando. */
  pause() {
    if (!this._recording || this._paused) return;
    this._paused = true;
    this._pauseStart = Date.now();
  }

  /** Sai da pausa. (A retomada do arquivo depois que o Android fecha o app é
   * continueFile — um método resume(state) com o mesmo nome já substituiu
   * este uma vez, e a pausa nunca mais saía.) */
  resume() {
    if (!this._paused) return;
    if (this._pauseStart) this._pausedMs += Date.now() - this._pauseStart;
    this._paused = false;
    this._pauseStart = null;
  }

  /** Grava direto num arquivo escolhido pelo usuário? (computador). Sem
   * isso, o log fica no aparelho e é baixado ao parar (celular). */
  static savesToChosenFile() {
    return 'showSaveFilePicker' in window;
  }

  /** Cria o arquivo (no computador, pelo diálogo "Salvar como") e escreve
   * o cabeçalho.
   * @returns nome do arquivo (pra mostrar na UI) */
  async start() {
    const filename = `${this._formatTimestamp(new Date())}.msl`;
    const sd = this._speeduinoData;
    const sdFresh = sd && Date.now() - sd.timestamp <= SPEEDUINO_STALE_MS;
    // Sem Speeduino lendo e com OBD2 conectado: log só do OBD2, sem as
    // colunas da Speeduino (vazias o arquivo inteiro travavam leitor). Sem
    // nenhum dos dois (log começando antes de conectar), como sempre foi.
    const withSd = !!sdFresh || !this._obdKeys;
    this._setColumns({
      lambda2: this._lambda2 != null,
      vss: sd?.vssConfigured !== false || sd.speedSource === 'gps' || sd.speedSource === 'obd',
      fuelTemp: sd?.fuelTempC != null,
      sd: withSd,
      obd: this._obdKeys,
    });
    const header =
      (withSd ? 'speeduino 202501: Speeduino 2025.01.7\n' : 'OBD2: ELM327\n') +
      `Capture Date: ${new Date().toString()}, File author: efi\n` +
      '#\n' +
      this._columns(COLUMN_NAMES).join('\t') + '\n' +
      this._columns(COLUMN_UNITS).join('\t') + '\n';

    let name = filename;
    if (MslLogger.savesToChosenFile()) {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'Log MSL (TunerStudio)', accept: { 'text/plain': ['.msl'] } }],
      });
      this._writable = await handle.createWritable();
      await this._writable.write(header);
      name = handle.name || filename;
    } else {
      this._deviceSink = await DeviceSink.create(filename);
      this._deviceSink.onFlushed = (size) => this.onFlushed?.(size);
      this._deviceSink.onError = (msg) => this.onError?.(msg);
      this._deviceSink.write(header);
      this._deviceSink._flush(); // arquivo nunca fica vazio esperando o 1º segundo
    }

    this._name = name;
    this._startTime = Date.now();
    this._pausedMs = 0;
    this._pauseStart = null;
    this.rowCount = 0;
    this._recording = true;
    this._paused = false;
    this._timer = setInterval(() => this._tick(), TICK_MS);

    return name;
  }

  /** O que precisa pra continuar este log no mesmo arquivo se o app for
   * fechado (celular): nome, início (o Time segue contando dele, então a
   * parada vira um salto no Time) e quais colunas opcionais o arquivo tem. */
  state() {
    return {
      name: this._name,
      start: this._startTime,
      lambda2: this._withLambda2,
      vss: this._withVss,
      fuelTemp: this._withFuelTemp,
      sd: this._withSd,
      obd: this._obdCols,
      pausedMs: this._pausedMs,
    };
  }

  /** Continua um log do aparelho no mesmo arquivo (estado de state()), sem
   * cabeçalho novo. Só no celular: no computador o arquivo foi escolhido num
   * diálogo, que precisaria de um toque pra abrir de novo. */
  async continueFile(state) {
    if (MslLogger.savesToChosenFile()) throw new Error('retomada só no armazenamento do aparelho');
    // Estado gravado por versão anterior não tem vss/fuelTemp/obd: o arquivo
    // dela também não tem essas colunas (e tem as da Speeduino).
    this._setColumns({
      lambda2: !!state.lambda2, vss: !!state.vss, fuelTemp: !!state.fuelTemp,
      sd: state.sd !== false, obd: Array.isArray(state.obd) ? state.obd : null,
    });
    this._deviceSink = await DeviceSink.create(state.name, { resume: true });
    this._deviceSink.onFlushed = (size) => this.onFlushed?.(size);
    this._deviceSink.onError = (msg) => this.onError?.(msg);
    this._name = state.name;
    this._startTime = state.start;
    this._pausedMs = Number.isFinite(state.pausedMs) ? state.pausedMs : 0;
    this._pauseStart = null;
    this.rowCount = 0;
    this._recording = true;
    this._paused = false;
    this._timer = setInterval(() => this._tick(), TICK_MS);
    return state.name;
  }

  _setColumns({ lambda2, vss, fuelTemp, sd = true, obd = null }) {
    this._withLambda2 = lambda2;
    this._withVss = vss;
    this._withFuelTemp = fuelTemp;
    this._withSd = sd;
    this._obdCols = obd ? [...obd] : null;
    const obdHas = new Set(obd ?? []);
    const skip = new Set();
    COLUMN_NAMES.forEach((_, i) => {
      if (i === 0) return; // Time
      if (i === LAMBDA2_COL) { if (!lambda2) skip.add(i); return; }
      if (i in OBD_ONLY) { if (!obdHas.has(OBD_ONLY[i])) skip.add(i); return; }
      let fromSd = sd;
      if (VSS_COLS.includes(i)) fromSd = sd && vss;
      if (FUEL_TEMP_COLS.includes(i)) fromSd = sd && fuelTemp;
      const fromObd = i in OBD_SHARED && obdHas.has(OBD_SHARED[i]);
      if (!fromSd && !fromObd) skip.add(i);
    });
    this._skipCols = skip;
  }

  _columns(values) {
    return values.filter((_, i) => !this._skipCols.has(i));
  }

  async stop() {
    this._recording = false;
    this._paused = false;
    this._pauseStart = null;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    // Espera qualquer linha ainda em voo terminar de gravar antes de
    // fechar o stream — fechar com escrita pendente perderia a linha.
    await this._rowQueue;
    if (this._writable) {
      try {
        await this._writable.close();
      } catch (e) {
        console.warn('[MSL] erro ao fechar log:', e);
      }
      this._writable = null;
    }
    if (this._deviceSink) {
      try {
        await this._deviceSink.close();
      } catch (e) {
        console.warn('[MSL] erro ao fechar log:', e);
      }
      this._deviceSink = null;
    }
  }

  _tick() {
    if (!this._recording || this._paused) return;
    this._writeRow();
  }

  _writeRow() {
    // Snapshot local — speeduinoData pode ser trocado pelo loop de poll
    // entre a leitura de um campo e outro; o snapshot evita misturar
    // campos de dois instantes diferentes na mesma linha.
    const now = Date.now();
    // Leitura da Speeduino velha (porta caiu, reconectando) não entra: repetir
    // o último valor por segundos mentiria no log. Sem nenhuma fonte viva, a
    // linha inteira fica de fora — o salto no Time mostra o buraco.
    const fresh = this._speeduinoData;
    const sd = fresh && now - fresh.timestamp <= SPEEDUINO_STALE_MS ? fresh : null;
    const obdFresh = this._obd;
    const obd = obdFresh && now - obdFresh.timestamp <= OBD_STALE_MS ? obdFresh : null;
    if (!sd && !obd && this._lambda1 == null && this._lambda2 == null) return;
    // Campo que existe nas duas fontes: Speeduino, senão OBD2.
    const v = (sdKey, obdKey = sdKey) => sd?.[sdKey] ?? obd?.[obdKey] ?? null;
    const num = (x, digits = 0) => (x != null ? (digits ? x.toFixed(digits) : String(Math.round(x))) : '');
    const t = (now - this._startTime) / 1000;
    // Lambda: sonda do OBD2 (banco 1) quando há ELM327 lendo; sem ele, a
    // sonda da própria Speeduino — carro só com Speeduino (Omega 2.2) tem a
    // wideband nela, e é essa a coluna Lambda do log do TunerStudio.
    const lambda1 = this._lambda1 ?? sd?.lambda ?? null;

    const fields = [
      t.toFixed(3),
      num(v('rpm')),
      num(v('mapKpa')),
      num(v('tpsPct'), 1),
      num(v('coolantC')),
      num(v('iatC')),
      num(v('baroKpa')),
      sd?.baroCorrectionPct != null ? String(sd.baroCorrectionPct) : '',
      sd?.veCurr != null ? String(sd.veCurr) : '',
      sd?.gammaE != null ? String(sd.gammaE) : '',
      num(v('lambdaTarget'), 3),
      lambda1 != null ? lambda1.toFixed(3) : '',
      this._lambda2 != null ? this._lambda2.toFixed(3) : '',
      // O limite de detonação anda junto com o teor de álcool do tanque —
      // mas isso é a tabela de VE, não a de ponto (que não entra aqui);
      // etanol continua útil pra separar tanque a tanque.
      num(v('ethanolPct')),
      sd?.rpmDot != null ? String(sd.rpmDot) : '',
      sd?.mapDot != null ? String(sd.mapDot) : '',
      sd?.tpsDot != null ? String(sd.tpsDot) : '',
      sd?.dfco != null ? String(sd.dfco) : '',
      sd?.engineStatus != null ? String(sd.engineStatus) : '',
      sd?.accelEnrichPct != null ? sd.accelEnrichPct.toFixed(0) : '',
      sd?.idleLoad != null ? String(sd.idleLoad) : '',
      sd?.airCorrPct != null ? String(sd.airCorrPct) : '',
      sd?.warmupPct != null ? String(sd.warmupPct) : '',
      sd?.egoCorrPct != null ? String(sd.egoCorrPct) : '',
      sd?.pw1Ms != null ? sd.pw1Ms.toFixed(3) : '',
      num(v('batteryV'), 1),
      sd?.syncLossCount != null ? String(sd.syncLossCount) : '',
      sd?.advanceDeg != null ? String(sd.advanceDeg) : (obd?.advanceDeg != null ? obd.advanceDeg.toFixed(1) : ''),
      num(v('vssKmh')),
      sd?.gear != null ? String(sd.gear) : '',
      sd?.fuelTempC != null ? String(sd.fuelTempC) : '',
      sd?.fuelTempCorrPct != null ? String(sd.fuelTempCorrPct) : '',
      // Só do OBD2.
      num(obd?.stftPct, 1),
      num(obd?.ltftPct, 1),
      num(obd?.loadPct, 1),
      num(obd?.mafGs, 2),
      num(obd?.o2V, 3),
      num(obd?.o2V2, 3),
      num(obd?.fuelRateLph, 2),
    ];
    const line = this._columns(fields).join('\t') + '\n';
    this.rowCount++;

    if (this._deviceSink) {
      this._deviceSink.write(line);
      return;
    }
    this._rowQueue = this._rowQueue
      .then(() => this._writable && this._writable.write(line))
      .catch((e) => console.warn('[MSL] erro ao escrever linha:', e));
  }

  _formatTimestamp(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_` +
      `${pad(date.getHours())}.${pad(date.getMinutes())}.${pad(date.getSeconds())}`;
  }
}
