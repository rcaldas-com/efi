// Mantém uma conexão serial (Speeduino ou ELM327) viva sozinha: lembra qual
// dispositivo foi escolhido e reabre o mesmo sem perguntar de novo quando
//  - a aba recarrega (o Android mata a aba em segundo plano com frequência),
//  - o app volta pra frente e a leitura tinha morrido (trocar pro Maps e
//    voltar derrubava a leitura e ficava tudo parado),
//  - o cabo solta e volta, ou as leituras param de responder.
// getDevices()/getPorts() devolvem o que o usuário já autorizou, sem seletor
// e sem precisar de toque — por isso dá pra reabrir sem interação.
//
// "Querer a conexão" (wanted) é o que fica guardado: só o Desconectar manual
// esquece o dispositivo. Enquanto quiser, tenta de novo a cada RETRY_MS.
import { findGrantedPort, portIdentity, matchesIdentity, useWebUsb } from './usbSerial.js';
import { diag, withTimeout } from './diag.js';

const RETRY_MS = 3000;
// Abrir/inicializar e fechar a porta às vezes nunca respondem depois que o
// Android recarrega a página (WebUSB/Bluetooth presos na página morta): sem
// limite o "Reconectando…" ficava preso pra sempre, sem tentar de novo.
// O setup da Speeduino espera ~2s do boot + assinatura + config.
const SETUP_TIMEOUT_MS = 15000;
const CLOSE_TIMEOUT_MS = 3000;
// Depois de tantas tentativas falhas pela USB, sugere tirar e pôr o cabo
// (o que solta o aparelho preso no sistema).
const HINT_AFTER = 5;

export class DeviceLink {
  /**
   * @param {object} o
   * @param {string} o.storageKey  chave no localStorage da identidade do dispositivo
   * @param {object} o.manager     Elm327Manager/SpeeduinoManager (connect(port), disconnect(), session)
   * @param {(port: any) => Promise<void>} o.setup  abre e inicializa; lança se não for o dispositivo certo
   * @param {number} [o.retryMs]      intervalo entre tentativas de reconexão
   * @param {number} [o.maxFailures]  leituras falhas seguidas que disparam reconexão (0 = não usa)
   * @param {number} [o.setupTimeoutMs] limite pra abrir/inicializar na reconexão
   * @param {number} [o.closeTimeoutMs] limite pra fechar a porta
   * @param {(text: string) => void} o.onStatus
   * @param {() => void} o.onUp     conectado (começa o poll)
   * @param {() => void} o.onDown   caiu ou desconectou (para o poll)
   */
  constructor({
    storageKey, manager, setup, maxFailures = 0, retryMs = RETRY_MS,
    setupTimeoutMs = SETUP_TIMEOUT_MS, closeTimeoutMs = CLOSE_TIMEOUT_MS, onStatus, onUp, onDown,
  }) {
    this.setupTimeoutMs = setupTimeoutMs;
    this.closeTimeoutMs = closeTimeoutMs;
    this.storageKey = storageKey;
    this.manager = manager;
    this.setup = setup;
    this.maxFailures = maxFailures;
    this.retryMs = retryMs;
    this.onStatus = onStatus;
    this.onUp = onUp;
    this.onDown = onDown;
    this.identity = this._load();
    this.up = false;
    this._failures = 0;
    this._reconnecting = false;
    this.name = storageKey.replace(/^efi\.device\./, '');
    this._listen();
  }

  /** Há dispositivo lembrado (o usuário quer essa conexão)? */
  get wanted() {
    return this.identity !== null;
  }

  /** Conexão nova pelo botão (abre o seletor do navegador; bluetooth: o
   * dos aparelhos pareados). */
  async connectNew(bluetooth = false) {
    await this._open(null, bluetooth);
  }

  /** O dispositivo lembrado é Bluetooth? */
  get bluetooth() {
    return this.identity?.transport === 'bt';
  }

  /** Desconectar manual: esquece o dispositivo, não reconecta mais. */
  async disconnect() {
    diag(`${this.name}: desconectado no botão`);
    this._forget();
    this._setDown();
    await this._close();
  }

  _close() {
    return withTimeout(this.manager.disconnect(), this.closeTimeoutMs, 'fechar a porta')
      .catch((e) => diag(`${this.name}: ${e.message}`));
  }

  /** Ao carregar a página: reabre o dispositivo lembrado, se houver. */
  async restore() {
    if (this.wanted) {
      diag(`${this.name}: reabrindo ${this.bluetooth ? 'Bluetooth' : 'USB'} lembrado`);
      await this.reconnect();
    }
  }

  /** O poll avisa cada leitura: falhas seguidas demais = conexão morta. */
  reportRead(ok) {
    if (ok) { this._failures = 0; return; }
    if (this.maxFailures && ++this._failures >= this.maxFailures) {
      diag(`${this.name}: ${this._failures} leituras sem resposta, reconectando`);
      this.reconnect();
    }
  }

  /** Confere se a leitura ainda está viva (app voltou pra frente, ou a cada
   * volta do poll); se não, reconecta. */
  check() {
    if (!this.wanted || this._reconnecting) return;
    if (!this.up || !this.manager.session.isReading()) {
      diag(`${this.name}: leitura parada (${this.up ? 'porta aberta' : 'desconectado'}), reconectando`);
      this.reconnect();
    }
  }

  async reconnect() {
    if (this._reconnecting || !this.wanted) return;
    this._reconnecting = true;
    this._setDown();
    let tries = 0;
    try {
      await this._close();
      while (this.wanted) {
        tries++;
        this.onStatus(tries > 1 ? `Reconectando… (tentativa ${tries})` : 'Reconectando…');
        const port = await findGrantedPort(this.identity).catch((e) => {
          diag(`${this.name}: procurar porta falhou: ${e.message}`);
          return null;
        });
        if (port) {
          try {
            await this._open(port, false, this.setupTimeoutMs);
            diag(`${this.name}: reconectado${tries > 1 ? ` na tentativa ${tries}` : ''}`);
            return;
          } catch (e) {
            console.warn(`[${this.storageKey}] reconexão falhou:`, e);
            const msg = e?.message || String(e);
            diag(`${this.name}: reconexão falhou: ${msg}`);
            const hint = !this.bluetooth && tries >= HINT_AFTER ? ' — se não voltar, tire e ponha o cabo USB' : '';
            this.onStatus(`Reconectando… falhou: ${msg}${hint}`);
          }
        } else {
          diag(`${this.name}: ${this.bluetooth ? 'porta Bluetooth' : 'aparelho USB'} não encontrado`);
          this.onStatus(this.bluetooth ? 'Aguardando o Bluetooth…' : 'Aguardando o cabo USB…');
        }
        await new Promise((r) => setTimeout(r, this.retryMs));
      }
    } finally {
      this._reconnecting = false;
    }
  }

  async _open(port, bluetooth = false, timeoutMs = 0) {
    try {
      const setup = this.setup(port, bluetooth);
      await (timeoutMs ? withTimeout(setup, timeoutMs, 'abrir a porta') : setup);
    } catch (e) {
      await this._close();
      throw e;
    }
    if (port === null) {
      // Escolhido agora no seletor: guarda pra reabrir depois. Bluetooth
      // guarda só o tipo (o navegador não dá o endereço do aparelho); porta
      // serial sem USB nem Bluetooth não tem como ser achada de novo.
      const id = portIdentity(this.manager.session.port);
      this._save(id.transport === 'bt' || id.vendorId != null ? id : null);
    } else if (!this.wanted) {
      // Desconectaram manualmente enquanto a reconexão abria a porta.
      await this.manager.disconnect().catch(() => {});
      return;
    }
    this._failures = 0;
    this.up = true;
    this.onUp();
  }

  _setDown() {
    if (!this.up) return;
    this.up = false;
    this.onDown();
  }

  _listen() {
    // No Android os eventos do Bluetooth não chegam (limitação do sistema);
    // lá a queda é percebida pelas leituras falhas (maxFailures).
    const targets = [useWebUsb() ? navigator.usb : null, 'serial' in navigator ? navigator.serial : null]
      .filter((t, i, all) => t && all.indexOf(t) === i);
    for (const target of targets) this._listenOn(target);
  }

  _listenOn(target) {
    // Cabo solto: não espera o timeout das leituras.
    target.addEventListener('disconnect', (ev) => {
      const dev = ev.device || ev.target || ev.port;
      if (this.wanted && matchesIdentity(this.identity, dev)) {
        diag(`${this.name}: aparelho desconectou (evento)`);
        this.reconnect();
      }
    });
    // Cabo de volta: tenta já, sem esperar a próxima volta do RETRY_MS.
    target.addEventListener('connect', (ev) => {
      const dev = ev.device || ev.target || ev.port;
      if (this.wanted && !this.up && !this._reconnecting && matchesIdentity(this.identity, dev)) this.reconnect();
    });
  }

  _load() {
    try {
      return JSON.parse(localStorage.getItem(this.storageKey)) || null;
    } catch {
      return null;
    }
  }

  _save(id) {
    this.identity = id;
    if (id) localStorage.setItem(this.storageKey, JSON.stringify(id));
    else localStorage.removeItem(this.storageKey);
  }

  _forget() {
    this._save(null);
  }
}
