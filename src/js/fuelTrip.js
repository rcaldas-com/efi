// Consumo médio desde o último abastecimento, pra calibrar o instantâneo
// contra o consumo real (tanque cheio → zera → roda com o painel conectado →
// enche de novo até a mesma referência → compara os litros que couberam).
//
// Soma km e litros a cada leitura da Speeduino. Intervalo maior que
// MAX_DT_MS entre duas leituras (desconectado, aba em segundo plano,
// reconectando) não entra — mesmo critério do TunerStudio nos acumulados dele.
// Fica no localStorage (gravado a cada SAVE_MS e quando a aba sai da frente),
// então sobrevive à aba recarregar e a dias entre um abastecimento e outro.
const MAX_DT_MS = 1000;
const SAVE_MS = 1000;

export class FuelTrip {
  constructor(storageKey = 'efi.fuelTrip', storage = globalThis.localStorage) {
    this.storageKey = storageKey;
    this.storage = storage;
    this.km = 0;
    this.liters = 0;
    this.since = Date.now();
    this._lastT = null;
    this._lastSave = 0;
    this._load();
  }

  /** Uma leitura: lph já com a correção aplicada; t em ms. */
  add(lph, kmh, t) {
    if (lph == null) { this._lastT = null; return; }
    const dt = this._lastT != null ? t - this._lastT : 0;
    this._lastT = t;
    if (dt <= 0 || dt > MAX_DT_MS) return;
    this.liters += (lph * dt) / 3.6e6;
    this.km += ((kmh ?? 0) * dt) / 3.6e6;
    if (t - this._lastSave >= SAVE_MS) this.save(t);
  }

  /** km/l médio; null até ter um mínimo pra não mostrar lixo nos primeiros metros. */
  get avgKml() {
    return this.km >= 0.5 && this.liters >= 0.05 ? this.km / this.liters : null;
  }

  /** Encheu o tanque: começa de novo. */
  reset(now = Date.now()) {
    this.km = 0;
    this.liters = 0;
    this.since = now;
    this._lastT = null;
    this.save(now);
  }

  /** A correção mudou (calibração): os litros já somados mudam na mesma
   * proporção, pra média bater na hora com a nova correção. */
  scaleLiters(factor) {
    this.liters *= factor;
    this.save();
  }

  /** Correção da distância mudou: km já somados na mesma proporção. */
  scaleKm(factor) {
    this.km *= factor;
    this.save();
  }

  save(now = Date.now()) {
    this._lastSave = now;
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify({ km: this.km, liters: this.liters, since: this.since }));
    } catch {}
  }

  _load() {
    try {
      const o = JSON.parse(this.storage?.getItem(this.storageKey));
      if (o && Number.isFinite(o.km) && Number.isFinite(o.liters)) {
        this.km = o.km;
        this.liters = o.liters;
        this.since = o.since || this.since;
      }
    } catch {}
  }
}

/** Valor calibrado no posto: atual × real ÷ calculado. Serve pra vazão do
 * bico (litros que couberam ÷ litros que o app somou) e pra correção da
 * distância (km do hodômetro ÷ km que o app contou). */
export function calibratedFactor(currentFactor, realLiters, computedLiters) {
  if (!(realLiters > 0) || !(computedLiters > 0)) return null;
  return currentFactor * (realLiters / computedLiters);
}

// Vazão de bico em lb/h (como vem na especificação) → cc/min: regra usual
// de 10,5 (gasolina ~0,72 g/cc: 453,6 g / 0,72 / 60). Diferença de
// densidade do combustível real cai na correção calibrada.
export const CC_MIN_PER_LB_H = 10.5;
