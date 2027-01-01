// De onde vem a velocidade quando há Speeduino: o sensor do carro (VSS), a
// do OBD2 ou o GPS do celular.
//
// A Speeduino devolve 0 tanto com o carro parado quanto sem fio nenhum no
// VSS, então "sem sinal" só se sabe de dois jeitos:
//   1. a tune tem o VSS desligado (vssMode 0): certo desde a conexão;
//   2. a tune tem VSS, mas ele fica em 0 com o carro andando. Quem prova que
//      o carro anda é o GPS (ou a velocidade do OBD2, se houver): >= 15 km/h
//      por 5 s com o VSS em 0. O GPS só é
//      ligado pra essa prova depois de 10 s somados acima de 1500 rpm sem
//      nenhum pulso do VSS: carro com o sensor bom nunca pede a localização.
// O caso 2 fica guardado no aparelho (na próxima vez o GPS já vale desde o
// começo) e se desfaz sozinho: 1 s de VSS acima de 0 e ele volta a valer.
const KEY_MORTO = 'efi.vssSemSinal';
const RPM_ANDANDO = 1500;
const SUSPEITA_MS = 10000;
const ANDANDO_KMH = 15;
const PROVA_MS = 5000; // folga pro atraso do GPS numa freada forte
const VOLTOU_MS = 1000;
const MAX_DT_MS = 1000;

export class SpeedSource {
  constructor(storage = globalThis.localStorage) {
    this.storage = storage;
    this.morto = storage?.getItem(KEY_MORTO) === '1';
    this.desligado = false; // VSS desligado na tune
    this._suspeitaMs = 0;
    this._provaMs = 0;
    this._pulsoMs = 0;
    this._t = null;
  }

  get semSinal() { return this.desligado || this.morto; }

  /** O GPS precisa estar ligado? (usar, ou provar que o VSS está mudo) */
  get querGps() { return this.semSinal || this._suspeitaMs >= SUSPEITA_MS; }

  /** Uma leitura da Speeduino. outraKmh: GPS ou OBD2, null sem leitura. */
  update({ vssKmh, configured, rpm, outraKmh, t }) {
    const dt = this._t != null ? Math.min(MAX_DT_MS, Math.max(0, t - this._t)) : 0;
    this._t = t;
    this.desligado = configured === false;
    if (this.desligado) return;
    if (vssKmh > 0) {
      this._suspeitaMs = this._provaMs = 0;
      this._pulsoMs += dt;
      if (this.morto && this._pulsoMs >= VOLTOU_MS) this._setMorto(false);
      return;
    }
    this._pulsoMs = 0;
    if (this.morto) return;
    if (rpm > RPM_ANDANDO) this._suspeitaMs += dt;
    this._provaMs = outraKmh >= ANDANDO_KMH ? this._provaMs + dt : 0;
    if (this._provaMs >= PROVA_MS) this._setMorto(true);
  }

  _setMorto(v) {
    this.morto = v;
    this._suspeitaMs = this._provaMs = 0;
    try {
      if (v) this.storage?.setItem(KEY_MORTO, '1');
      else this.storage?.removeItem(KEY_MORTO);
    } catch { /* sem armazenamento: vale só nesta abertura */ }
  }

  /** A velocidade que vale: { kmh, fonte: 'vss'|'obd'|'gps' }. gps: null =
   * não dá pra usar (desligado, sem permissão); senão { kmh, teveLeitura }.
   * Antes da 1ª leitura do GPS fica o 0 da ECU (coluna vazia no log inteiro
   * travava leitor); depois, GPS sem sinal é null, não 0. */
  escolher(vssKmh, obdKmh, gps) {
    if (!this.semSinal) return { kmh: vssKmh, fonte: 'vss' };
    if (obdKmh != null) return { kmh: obdKmh, fonte: 'obd' };
    if (!gps) return { kmh: vssKmh, fonte: 'vss' };
    return { kmh: gps.kmh ?? (gps.teveLeitura ? null : vssKmh), fonte: 'gps' };
  }
}

const GPS_VELHO_MS = 5000; // igual ao Android
const GPS_PARADO_KMH = 2;  // ruído do GPS com o carro parado

/** Velocidade do GPS do aparelho (Geolocation, ~1 leitura/s; precisa de
 * HTTPS, da permissão de localização e do app na frente). */
export class GpsSpeed {
  constructor(geo = globalThis.navigator?.geolocation) {
    this.geo = geo;
    this.negado = false;
    this.teveLeitura = false;
    this.onEstado = null;
    this._watch = null;
    this._kmh = null;
    this._t = 0;
  }

  get ligado() { return this._watch != null; }
  get disponivel() { return !!this.geo && !this.negado; }

  start() {
    if (this.ligado || !this.disponivel) return;
    this.teveLeitura = false;
    this._kmh = null;
    this._watch = this.geo.watchPosition(
      (pos) => this._leitura(pos.coords.speed),
      (err) => {
        if (err.code !== 1) return; // sem sinal agora: o GPS continua tentando
        this.stop();
        this.negado = true;
        this.onEstado?.();
      },
      { enableHighAccuracy: true, maximumAge: 0 },
    );
    this.onEstado?.();
  }

  stop() {
    if (!this.ligado) return;
    this.geo.clearWatch(this._watch);
    this._watch = null;
    this._kmh = null;
    this.onEstado?.();
  }

  _leitura(ms, now = Date.now()) {
    let kmh = ms != null && Number.isFinite(ms) ? ms * 3.6 : null;
    // Alguns aparelhos param de informar a velocidade com o carro parado:
    // vale 0 só se ele já vinha quase parando.
    if (kmh == null) {
      if (this._kmh == null || this._kmh > 5) return;
      kmh = 0;
    }
    this._kmh = kmh < GPS_PARADO_KMH ? 0 : Math.round(kmh * 10) / 10;
    this._t = now;
    if (!this.teveLeitura) { this.teveLeitura = true; this.onEstado?.(); }
  }

  /** km/h da última leitura; null se não há uma recente. */
  kmh(now = Date.now()) {
    return this.ligado && this._kmh != null && now - this._t <= GPS_VELHO_MS ? this._kmh : null;
  }
}
