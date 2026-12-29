// O que ler do OBD2 a cada volta do loop, pra qualquer carro.
//
// O ELM327 responde um PID por vez (~40–60 ms na USB, mais no Bluetooth),
// então cada PID a mais derruba a frequência dos outros. Até 12/2026 o app
// tinha dois modos: só as duas sondas wideband (tela de lambda ou
// gravando), ou só RPM/água/ar/velocidade (painel) — feito pro Omega 3.6,
// cuja injeção original tem wideband. Num carro sem wideband (Citroën C3,
// sonda comum) o log saía vazio e o painel parava ao gravar.
//
// Agora é um modo só, independente da tela: sonda wideband em toda volta,
// mais o PID mais atrasado em relação ao intervalo desejado (OBD_PIDS[].ms)
// — rotação e MAP/TPS rápidos, temperaturas devagar. Sem wideband, até 3
// PIDs por volta. O painel, o gráfico e o log leem o mesmo snapshot. Custo:
// a wideband cai de ~10 Hz pra ~6–7 Hz na USB.
//
// Sonda comum (narrowband) entra no rodízio como um PID qualquer, sem
// prioridade (NARROW_MS): só diz rico/pobre, não serve pra ajustar mistura,
// e em toda volta ela tomava metade do link — no C3 pelo Bluetooth (~230 ms
// por pedido) a rotação ia a cada ~2 s e a água a cada ~20 s (12/2026).
// No rodízio: rotação ~1 s, sonda ~2,5 s, água ~13 s.
//
// Sinais escolhidos (Configurações → OBD2, `reset(selecionados)`): só o que
// está marcado é lido, mostrado e gravado. Cada sinal a mais divide o link;
// no Bluetooth o app limita a quantidade (ver app.js).
import { OBD_PIDS } from './elm327.js';

// PID que não responde N vezes seguidas sai da lista (carro que não diz
// quais tem, ou que diz e não responde): cada NO DATA custa um timeout.
const MAX_FAILS = 8;
const BATTERY = { key: 'batteryV', nome: 'Bateria (no adaptador)', ms: 2000 };
// Id da sonda na seleção (banco 1 e 2, wideband ou comum).
export const SINAL_SONDA = 'o2';
const NARROW_MS = 400; // = STFT/carga: o último dos rápidos
// Validade dos valores: enquanto as voltas continuam fechando (o link está
// vivo), o último valor de cada PID vale até a próxima leitura dele — mesmo
// que demore. No Bluetooth com protocolo lento (Citroën C3, ~230 ms por
// pedido) a volta leva ~0,5 s e o rodízio relê a rotação a cada ~2 s e a
// água a cada ~20 s; até 12/2026 o valor vencia em max(1,5 s, 3× o intervalo
// desejado) e o painel piscava, com buracos no log. Volta que não fecha em
// max(2 s, 3× a duração normal) = link parado: tudo some.
const ALIVE_MIN_MS = 2000;
// ECU calada (ignição desligada): o adaptador segue respondendo (bateria) e
// todo PID falha junto. Antes saíam todos depois de 8 falhas e o painel
// ficava vazio até reconectar (C3, 12/2026). Agora a falha de um PID só
// conta se a ECU respondeu outra coisa desde a tentativa anterior dele (o
// problema é o PID, não a ECU) — ver _fail —, e sem resposta nenhuma da ECU
// por max(5 s, 3× a volta) os valores dela somem da tela (não ficam
// congelados) e voltam quando ela responder.
const ECU_SILENT_MIN_MS = 5000;

export class ObdPoller {
  constructor(elm) {
    this.elm = elm;
    this.reset();
  }

  /** O que o carro conectado oferece, na ordem do painel: [{ key, nome }]. */
  available() {
    const out = [];
    if ((this.elm.o2 ?? []).some(Boolean)) out.push({ key: SINAL_SONDA, nome: 'Sonda' });
    for (const d of OBD_PIDS) if (this.elm.has(d.pid)) out.push({ key: d.key, nome: d.nome });
    out.push({ key: BATTERY.key, nome: BATTERY.nome });
    return out;
  }

  /** Depois de (re)conectar ou de mudar a escolha: refaz a lista com o que o
   * carro tem e foi escolhido (selecionados: Set de keys; null = todos). */
  reset(selecionados = null) {
    const quer = (k) => !selecionados || selecionados.has(k);
    this.sensors = quer(SINAL_SONDA) ? [...(this.elm.o2 ?? [])] : [];
    const narrow = this.sensors
      .map((s, i) => (s?.kind === 'narrow' ? { key: i === 0 ? 'o2V' : 'o2V2', ms: NARROW_MS, sensor: s } : null))
      .filter(Boolean);
    this.items = [
      ...narrow,
      ...OBD_PIDS.filter((d) => this.elm.has(d.pid) && quer(d.key)),
      ...(quer(BATTERY.key) ? [BATTERY] : []),
    ];
    // Só wideband é lida em toda volta (posição = banco: 0 → lambda, 1 → lambda2)
    this.everyCycle = this.sensors.map((s) => (s && s.kind !== 'narrow' ? s : null));
    this.last = new Map();
    this.fails = new Map();
    this.values = {};
    this.lastCycleEnd = null;
    this.cycleMs = null;
    this.lastEcuOk = null;
  }

  /** Tipo da sonda do banco 1: 'current' | 'ratio' (wideband) | 'narrow' | null. */
  get o2Kind() {
    return this.sensors[0]?.kind ?? null;
  }

  /** Campos que este carro entrega (pras colunas do log). */
  keys() {
    const k = new Set(this.items.map((d) => d.key));
    const [s1, s2] = this.sensors;
    if (s1) k.add(s1.kind === 'narrow' ? 'o2V' : 'lambda');
    if (s2) k.add(s2.kind === 'narrow' ? 'o2V2' : 'lambda2');
    return k;
  }

  /** Até n itens vencidos, do mais atrasado (proporcional ao intervalo) pro menos. */
  pick(now, n) {
    return this.items
      .map((d) => ({ d, late: (now - (this.last.get(d.key) ?? -Infinity)) / d.ms }))
      .filter((x) => x.late >= 1)
      .sort((a, b) => b.late - a.late)
      .slice(0, n)
      .map((x) => x.d);
  }

  _set(key, value) {
    this.values[key] = value;
  }

  /** A ECU respondeu alguma coisa há pouco? */
  _ecuAlive(now) {
    return this.lastEcuOk != null &&
      now - this.lastEcuOk <= Math.max(ECU_SILENT_MIN_MS, 3 * (this.cycleMs ?? 0));
  }

  /** Conta falha seguida; true = tirar da lista. Item da ECU: `since` é a
   * tentativa anterior dele, e a falha só conta se a ECU respondeu outra
   * coisa depois dela. since = null: não depende da ECU (bateria). */
  _fail(key, ok, since) {
    const ecuAnswered = this.lastEcuOk != null && this.lastEcuOk > (since ?? -Infinity);
    if (!ok && since !== null && !ecuAnswered) return false;
    const n = ok ? 0 : (this.fails.get(key) ?? 0) + 1;
    this.fails.set(key, n);
    return n >= MAX_FAILS;
  }

  async _read(d) {
    if (d === BATTERY) return this.elm.readBatteryVoltage();
    if (d.sensor) return (await this.elm.readO2(d.sensor)).volts;
    return this.elm.readPid(d);
  }

  /** Uma volta: wideband + os PIDs vencidos (sonda comum entre eles). */
  async cycle(now = () => Date.now()) {
    const start = now();
    for (let i = 0; i < this.everyCycle.length; i++) {
      const s = this.everyCycle[i];
      if (!s) continue;
      const since = this.last.get(`o2_${i}`);
      const r = await this.elm.readO2(s);
      this.last.set(`o2_${i}`, now());
      const suf = i === 0 ? '' : '2';
      // Falhou: fica o último valor (não pisca); some se falhar sempre.
      if (r.lambda != null) {
        this._set(`lambda${suf}`, r.lambda);
        this.lastEcuOk = now();
      }
      // Sem a lista de suportados (carro não respondeu 0100), a sonda que
      // nunca responde sai: banco 2 de motor com um banco só.
      if (!this.elm.supported && this._fail(`o2_${i}`, r.lambda != null, since)) {
        this.everyCycle[i] = null;
        this.sensors[i] = null;
        delete this.values[`lambda${suf}`];
      }
    }
    const extras = this.everyCycle.some(Boolean) ? 1 : 3;
    for (const d of this.pick(now(), extras)) {
      const since = this.last.get(d.key);
      const v = await this._read(d);
      const t = now();
      this.last.set(d.key, t);
      // Leitura que falha (resposta atrasada, NO DATA de vez em quando) não
      // apaga o valor: no C3 pelo Bluetooth isso fazia sinal sumir e voltar.
      if (v != null) {
        this._set(d.key, v);
        if (d !== BATTERY) this.lastEcuOk = t;
      }
      if (this._fail(d.key, v != null, d === BATTERY ? null : since)) {
        this.items = this.items.filter((x) => x !== d);
        delete this.values[d.key];
        if (d.sensor) this.sensors[this.sensors.indexOf(d.sensor)] = null;
      }
    }
    const end = now();
    const dur = end - start;
    this.cycleMs = this.cycleMs == null ? dur : 0.8 * this.cycleMs + 0.2 * dur;
    this.lastCycleEnd = end;
  }

  /** Último valor de cada PID, enquanto o link estiver vivo (ver ALIVE_MIN_MS)
   * — os da ECU, só enquanto ela responde (ver ECU_SILENT_MIN_MS). */
  snapshot(now = Date.now()) {
    const out = { timestamp: now, o2Kind: this.o2Kind };
    const alive = this.lastCycleEnd != null &&
      now - this.lastCycleEnd <= Math.max(ALIVE_MIN_MS, 3 * (this.cycleMs ?? 0));
    const ecu = alive && this._ecuAlive(now);
    for (const [k, v] of Object.entries(this.values)) out[k] = (k === BATTERY.key ? alive : ecu) ? v : null;
    return out;
  }
}
