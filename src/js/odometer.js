// Hodômetro do car app: a distância que o painel lê (VSS × correção da
// distância) somada no km do carro lá no controle de manutenções.
//
// Contador próprio, separado do FuelTrip: zerar a média (tanque cheio) ou
// calibrar não mexe aqui, e isto não mexe no consumo. Cada vínculo
// aparelho↔carro tem um id aleatório e um total que só cresce desde o
// vínculo; o app manda o TOTAL (nunca o pedaço novo) e o car app soma só a
// diferença pro que já recebeu daquele vínculo — reenviar não duplica. A
// fração de km fica aqui até completar o próximo inteiro.
//
// Mesmo critério do FuelTrip: intervalo > 1s entre leituras não soma
// (desconectado, aba congelada). Gravado no localStorage a cada 1s e no
// pagehide/freeze.
const MAX_DT_MS = 1000;
const SAVE_MS = 1000;

function novoVinculo() {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export class Odometer {
  constructor(storageKey = 'efi.odometer', storage = globalThis.localStorage) {
    this.storageKey = storageKey;
    this.storage = storage;
    this.carId = null;
    this.carNome = null;
    this.vinculo = null;
    this.km = 0;        // total desde o vínculo (com fração)
    this.enviado = 0;   // inteiro que o car app confirmou ter somado
    this.kmCar = null;  // km do carro no car app, na última resposta
    this.ultimoEnvio = null;
    this._lastT = null;
    this._lastSave = 0;
    this._load();
  }

  get vinculado() { return !!(this.carId && this.vinculo); }

  /** Km inteiros que ainda não entraram no car app. */
  get pendente() { return this.vinculado ? Math.max(0, Math.floor(this.km) - this.enviado) : 0; }

  /** Uma leitura de velocidade (já com a correção da distância); t em ms. */
  add(kmh, t) {
    if (!this.vinculado || kmh == null) { this._lastT = null; return; }
    const dt = this._lastT != null ? t - this._lastT : 0;
    this._lastT = t;
    if (dt <= 0 || dt > MAX_DT_MS) return;
    this.km += (Math.max(0, kmh) * dt) / 3.6e6;
    if (t - this._lastSave >= SAVE_MS) this.save(t);
  }

  vincular(carId, carNome, kmCar = null) {
    this.carId = carId;
    this.carNome = carNome;
    this.vinculo = novoVinculo();
    this.km = 0;
    this.enviado = 0;
    this.kmCar = kmCar;
    this.ultimoEnvio = null;
    this._lastT = null;
    this.save();
  }

  desvincular() {
    this.carId = this.carNome = this.vinculo = null;
    this.km = 0;
    this.enviado = 0;
    this.kmCar = null;
    this.ultimoEnvio = null;
    this._lastT = null;
    this.save();
  }

  /** O que mandar pro car app. */
  pacote() { return { vinculo: this.vinculo, total: Math.round(this.km * 1000) / 1000 }; }

  /** Resposta do car app ({km, enviado}). Se lá já tem mais do que aqui
   * (localStorage voltou atrás), segue de lá: nunca soma duas vezes. */
  confirmar(r, now = Date.now()) {
    if (Number.isFinite(r?.enviado)) {
      this.enviado = Math.max(this.enviado, r.enviado);
      if (this.km < this.enviado) this.km = this.enviado;
    }
    if (Number.isFinite(r?.km)) this.kmCar = r.km;
    this.ultimoEnvio = now;
    this.save(now);
  }

  save(now = Date.now()) {
    this._lastSave = now;
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify({
        carId: this.carId, carNome: this.carNome, vinculo: this.vinculo, km: this.km,
        enviado: this.enviado, kmCar: this.kmCar, ultimoEnvio: this.ultimoEnvio,
      }));
    } catch {}
  }

  _load() {
    try {
      const o = JSON.parse(this.storage?.getItem(this.storageKey));
      if (o && o.carId && o.vinculo && Number.isFinite(o.km)) {
        Object.assign(this, {
          carId: o.carId, carNome: o.carNome ?? null, vinculo: o.vinculo, km: o.km,
          enviado: Number.isFinite(o.enviado) ? o.enviado : 0,
          kmCar: Number.isFinite(o.kmCar) ? o.kmCar : null, ultimoEnvio: o.ultimoEnvio ?? null,
        });
      }
    } catch {}
  }
}
