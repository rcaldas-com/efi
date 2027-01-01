// Dashboard estilo painel automotivo — cada sinal desenhado de um jeito que
// combina com a natureza dele, não uma grade uniforme de gauges idênticos:
//
//   - RPM: conta-giros grande, com ponteiro e zonas coloridas, mais o valor
//     em dígitos. Velocidade em dígitos maiores no centro dele, e o lambda
//     atual (com o alvo) no vão de baixo do mostrador — é o número que se
//     acompanha acertando a tune.
//   - Água/Ar admissão: cúpulas grandes no meio (são as duas que importam
//     pra não fundir o motor), ladeadas por MAP e TPS.
//   - MAP/TPS: os dois andam quase juntos (carga do motor) — barras
//     verticais curtas e largas que enchem de baixo pra cima.
//   - Ponto/Flex/Baro/IAC/Trim: mesma tipografia das cúpulas (valor,
//     unidade, rótulo), sem o arco — consulta ocasional, não algo pra reagir
//     em cima. Flex só aparece se estiver habilitado na tune. A ventoinha é
//     uma luz na barra inferior (app.js).
//
// Celular em pé: conta-giros em cima na largura toda, as duas faixas
// embaixo. Deitado: conta-giros à esquerda, faixas à direita.
//
// RPM/água/ar/velocidade vêm do ELM327 quando ele está ligado; sem ele, da
// Speeduino. MAP/TPS/ponto/baro/flex/lambda: da Speeduino; sem ela, do OBD2
// se o carro tiver o PID. Ventoinha e IAC só existem na Speeduino (o OBD2
// padrão não tem). Duas fontes independentes, atualizadas por
// updateData() (OBD2) e updateSpeeduinoData() separados.

import { lambdaZone } from './lambdaChart.js';

const COLOR_BG = '#16213E';
const COLOR_GAUGE_BG = '#1E2A4A';
const COLOR_ARC_BG = '#2A3A5C';
const COLOR_GREEN = '#4CAF50';
const COLOR_YELLOW = '#FFC107';
const COLOR_RED = '#F44336';
const COLOR_BLUE = '#2196F3';
const COLOR_TEXT = '#EEEEEE';
const COLOR_LABEL = 'rgba(255,255,255,0.6)';
const COLOR_UNIT = 'rgba(255,255,255,0.45)';
const COLOR_STALE = 'rgba(255,255,255,0.3)';

const RPM_MAX = 7000;
const RPM_YELLOW = 4000;
const RPM_RED = 5500;

// Geometria do conta-giros em múltiplos de r (pro layout caber sem cortar):
// aro com espessura vai até 1.065r pra cada lado e pra cima; embaixo, a
// linha do alvo de lambda fica em ~0.9r.
const TACH_HALF_W = 1.07;
const TACH_TOP = 1.07;
const TACH_H = TACH_TOP + 0.92;
// Constante de tempo da média do consumo instantâneo.
const CONSUMPTION_TAU_MS = 1500;

function rpmColor(rpm) {
  if (rpm == null) return COLOR_GREEN;
  if (rpm > RPM_RED) return COLOR_RED;
  if (rpm > RPM_YELLOW) return COLOR_YELLOW;
  return COLOR_GREEN;
}
function coolantColor(t) {
  if (t == null) return COLOR_GREEN;
  if (t > 105) return COLOR_RED;
  if (t > 95) return COLOR_YELLOW;
  if (t < 60) return COLOR_BLUE;
  return COLOR_GREEN;
}
function speedColor(s) {
  if (s == null) return COLOR_GREEN;
  if (s > 140) return COLOR_RED;
  if (s > 100) return COLOR_YELLOW;
  return COLOR_GREEN;
}
function tpsColor(t) {
  if (t == null) return COLOR_GREEN;
  if (t > 80) return COLOR_RED;
  if (t > 50) return COLOR_YELLOW;
  return COLOR_GREEN;
}
// Faixa/cores dadas pelo usuário (não existe equivalente no Android — lá é
// ciano fixo): azul até 20°C, verde até 35, amarelo até 45, vermelho daí.
function intakeAirColor(t) {
  if (t == null) return COLOR_GREEN;
  if (t > 45) return COLOR_RED;
  if (t > 35) return COLOR_YELLOW;
  if (t > 20) return COLOR_GREEN;
  return COLOR_BLUE;
}
// Faixas absolutas, as mesmas do gráfico (lambdaZone); sem leitura, neutra.
const LAMBDA_COLORS = { ok: COLOR_GREEN, rico: COLOR_BLUE, pobre: COLOR_YELLOW, extremo: COLOR_RED };
export function lambdaColor(lambda) {
  return lambda == null ? COLOR_TEXT : LAMBDA_COLORS[lambdaZone(lambda)];
}

function polar(cx, cy, r, deg) {
  const rad = (deg * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}
function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}
function fmt(v, digits = 0) {
  return v != null ? v.toFixed(digits) : '—';
}

export class DashboardView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    this.rpm = null;
    this.coolantTemp = null;
    this.intakeAirTemp = null;
    this.speed = null;
    this.batteryVoltage = null;
    this.speeduinoAdvance = null;
    this.speeduinoMap = null;
    this.speeduinoBaro = null;
    this.speeduinoFlexPct = null;
    this.speeduinoTps = null;
    this.speeduinoLambda = null;
    this.speeduinoLambdaTarget = null;
    // Do OBD2 (carro com a injeção original): o que existe nos PIDs padrão.
    this.obdMap = null;
    this.obdTps = null;
    this.obdAdvance = null;
    this.obdBaro = null;
    this.obdFlexPct = null;
    this.obdLambda = null;
    this.obdLambdaTarget = null;
    this.obdO2V = null; // sonda comum (V), quando não há wideband
    this.obdStft = null;
    this.obdLtft = null;
    // Speeduino mandando dado (leituras só dela — ponto, flex, ventoinha —
    // só aparecem com ela; sem nada conectado, nem o OBD2 tendo, somem).
    this.speeduinoInUse = false;
    // A Speeduino também manda RPM/água/ar/velocidade. Com OBD2 ligado vale
    // o OBD2 (como no Android); sem ele (carro só com Speeduino, Omega 2.2)
    // os gauges mostram o da Speeduino em vez de ficar em "—".
    this.speeduinoRpm = null;
    this.speeduinoCoolant = null;
    this.speeduinoIat = null;
    this.speeduinoSpeed = null;
    // speeduinoSpeed veio do GPS do celular (carro sem VSS, speedSource.js).
    this.speedGps = false;
    // Conexão caiu e está reconectando: os últimos valores ficam, apagados.
    this.speeduinoStale = false;
    // Config da tune (null = desconhecido → mostra).
    this.flexEnabled = null;
    this.fanMode = null;
    this.vssEnabled = null;
    this.iacMode = null; // 'stepper' | 'pwm' | null (sem IAC ou liga/desliga)
    // Consumo e IAC (consumo suavizado: a 10 Hz o L/h pula muito com o PW).
    this.speeduinoIdle = null;
    this.fuelLphRaw = null;
    this.fuelLphAvg = null;
    this.speedAvg = null;
    this._avgT = 0;
    // Consumo médio desde o último abastecimento (FuelTrip, do app).
    this.tripAvgKml = null;
    this.tripKm = 0;
    // Correção da distância só pro consumo (hodômetro/GPS ÷ VSS; não vale
    // com a velocidade vindo do GPS, que já é a real); a
    // velocidade no mostrador continua a do VSS.
    this.distFactor = 1;
    // Toque numa leitura: o app decide o que fazer (MÉDIA → zerar).
    this.onReadoutTap = null;
    this._hits = [];
    canvas.addEventListener('click', (ev) => {
      const r = canvas.getBoundingClientRect();
      const x = ev.clientX - r.left;
      const y = ev.clientY - r.top;
      const hit = this._hits.find((b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1);
      if (hit && this.onReadoutTap) this.onReadoutTap(hit.key);
    });

    this._resize();
    this._resizeObserver = new ResizeObserver(() => this._resize());
    this._resizeObserver.observe(canvas);
  }

  _resize() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._draw();
  }

  /** Dados do OBD2 (ObdPoller.snapshot(): mesmos nomes da Speeduino). */
  updateData(d) {
    this.rpm = d.rpm ?? null;
    this.coolantTemp = d.coolantC ?? null;
    this.intakeAirTemp = d.iatC ?? null;
    this.speed = d.vssKmh ?? null;
    this.batteryVoltage = d.batteryV ?? null;
    this.obdMap = d.mapKpa ?? null;
    this.obdTps = d.tpsPct ?? null;
    this.obdAdvance = d.advanceDeg ?? null;
    this.obdBaro = d.baroKpa ?? null;
    this.obdFlexPct = d.ethanolPct ?? null;
    this.obdLambda = d.lambda ?? null;
    this.obdLambdaTarget = d.lambdaTarget ?? null;
    this.obdO2V = d.o2Kind === 'narrow' ? (d.o2V ?? null) : null;
    this.obdStft = d.stftPct ?? null;
    this.obdLtft = d.ltftPct ?? null;
    this._draw();
  }

  /** Atualizado por um loop de poll independente (Speeduino tem sua
   * própria porta USB) — pode chegar em instantes diferentes de
   * updateData(), por isso é um método separado, não parte do mesmo
   * "pacote" de dados. */
  updateSpeeduinoData(data) {
    this.speeduinoAdvance = data.advanceDeg ?? null;
    this.speeduinoMap = data.mapKpa ?? null;
    this.speeduinoBaro = data.baroKpa ?? null;
    this.speeduinoFlexPct = data.ethanolPct ?? null;
    this.speeduinoTps = data.tpsPct ?? null;
    this.speeduinoLambda = data.lambda ?? null;
    this.speeduinoLambdaTarget = data.lambdaTarget ?? null;
    this.speeduinoRpm = data.rpm ?? null;
    this.speeduinoCoolant = data.coolantC ?? null;
    this.speeduinoIat = data.iatC ?? null;
    this.speeduinoSpeed = data.vssKmh ?? null;
    this.speedGps = data.speedSource === 'gps';
    this.speeduinoIdle = data.idleLoad ?? null;
    this._averageConsumption(data.fuelLph ?? null, data.vssKmh ?? null, data.timestamp ?? Date.now());
    this.speeduinoStale = false;
    this.speeduinoInUse = true;
    this._draw();
  }

  /** Média móvel exponencial (~1,5s) do L/h e da velocidade — o km/l
   * instantâneo sai da razão das duas médias. */
  _averageConsumption(lph, kmh, t) {
    this.fuelLphRaw = lph;
    if (lph == null) { this.fuelLphAvg = this.speedAvg = null; return; }
    const dt = this._avgT ? Math.min(2000, Math.max(0, t - this._avgT)) : 0;
    this._avgT = t;
    const a = this.fuelLphAvg == null ? 1 : 1 - Math.exp(-dt / CONSUMPTION_TAU_MS);
    this.fuelLphAvg = this.fuelLphAvg == null ? lph : this.fuelLphAvg + a * (lph - this.fuelLphAvg);
    const v = kmh ?? 0;
    this.speedAvg = this.speedAvg == null ? v : this.speedAvg + a * (v - this.speedAvg);
  }

  /** Consumo médio acumulado (km/l desde o último zerar). */
  setTrip({ avgKml, km }) {
    this.tripAvgKml = avgKml ?? null;
    this.tripKm = km ?? 0;
  }

  /** O que a tune tem habilitado (lido uma vez por conexão). */
  setSpeeduinoConfig({ flexEnabled, fanMode, vssEnabled, iacMode }) {
    this.flexEnabled = flexEnabled ?? null;
    this.fanMode = fanMode ?? null;
    this.vssEnabled = vssEnabled ?? null;
    this.iacMode = iacMode ?? null;
    this._draw();
  }

  setSpeeduinoStale(stale) {
    this.speeduinoStale = stale;
    this._draw();
  }

  get shownRpm() { return this.rpm ?? this.speeduinoRpm; }
  get shownCoolant() { return this.coolantTemp ?? this.speeduinoCoolant; }
  get shownIat() { return this.intakeAirTemp ?? this.speeduinoIat; }
  get shownSpeed() { return this.speed ?? this.speeduinoSpeed; }

  clearData() {
    this.rpm = this.coolantTemp = this.intakeAirTemp = this.speed = this.batteryVoltage = null;
    this.obdMap = this.obdTps = this.obdAdvance = this.obdBaro = this.obdFlexPct = null;
    this.obdLambda = this.obdLambdaTarget = this.obdO2V = this.obdStft = this.obdLtft = null;
    this._draw();
  }

  /** Valor da Speeduino, senão do OBD2, com a cor certa (cinza só se veio
   * da Speeduino e ela caiu). */
  _either(sdVal, obdVal, color) {
    return sdVal != null ? { v: sdVal, color: this._sd(color) } : { v: obdVal, color };
  }

  /** Chamado quando a Speeduino desconecta — os gauges dela voltam a
   * mostrar "—", os outros (OBD2) continuam como estavam. */
  clearSpeeduinoData() {
    this.speeduinoAdvance = this.speeduinoMap = this.speeduinoBaro = null;
    this.speeduinoFlexPct = this.speeduinoTps = null;
    this.speeduinoLambda = this.speeduinoLambdaTarget = null;
    this.speeduinoRpm = this.speeduinoCoolant = this.speeduinoIat = this.speeduinoSpeed = null;
    this.speedGps = false;
    this.speeduinoIdle = this.fuelLphRaw = this.fuelLphAvg = this.speedAvg = null;
    this._avgT = 0;
    this.speeduinoStale = false;
    this.speeduinoInUse = false;
    this.flexEnabled = this.fanMode = this.vssEnabled = this.iacMode = null;
    this._draw();
  }

  /** Cor de um valor que vem da Speeduino — cinza se a conexão caiu. */
  _sd(color) {
    return this.speeduinoStale ? COLOR_STALE : color;
  }

  _draw() {
    const ctx = this.ctx;
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    // Canvas escondido (display:none enquanto a tela de lambda está ativa)
    // tem bounding rect zerado — desenhar nesse estado joga raio negativo
    // no ctx.arc() das gauges (IndexSizeError). Nada a desenhar mesmo.
    if (w <= 0 || h <= 0) return;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = COLOR_BG;
    ctx.fillRect(0, 0, w, h);

    const pad = Math.max(6, Math.min(w, h) * 0.02);
    let tachBox, side;
    if (h >= w * 1.15) {
      // Em pé: conta-giros na largura toda (sem passar da borda), as duas
      // faixas embaixo.
      const r = Math.min((w - 2 * pad) / 2 / TACH_HALF_W, (h * 0.52) / TACH_H);
      tachBox = { x: pad, y: pad, w: w - 2 * pad, h: r * TACH_H };
      const y = pad + tachBox.h;
      side = { x: pad, y, w: w - 2 * pad, h: h - y - pad };
    } else {
      // Deitado: conta-giros à esquerda na altura toda, faixas à direita.
      const tachW = Math.min(w * 0.5, ((h - 2 * pad) / TACH_H) * 2 * TACH_HALF_W);
      tachBox = { x: pad, y: pad, w: tachW - pad, h: h - 2 * pad };
      side = { x: tachW + pad, y: pad, w: w - tachW - 2 * pad, h: h - 2 * pad };
    }

    // Leituras: o par de consumo (instantâneo + média) vai no vão entre MAP
    // e TPS, em cima das cúpulas; o resto na faixa de baixo — até 4 por
    // linha, mais que isso duas linhas.
    const { top, bottom } = this._readoutItems();
    // Sem nenhuma leitura (carro só com OBD2 sem esses PIDs), sem faixa.
    const rows = bottom.length > 4
      ? [bottom.slice(0, Math.ceil(bottom.length / 2)), bottom.slice(Math.ceil(bottom.length / 2))]
      : bottom.length ? [bottom] : [];
    const barW = Math.max(44, Math.min(side.w * 0.15, 76));
    const midW = side.w - 2 * barW - 2 * pad;
    const domeCellW = midW / 2;
    let rDome = Math.max(10, Math.min(domeCellW * 0.46, (side.h * 0.56) / 1.75));

    // Tamanho único de valor pra tudo (cúpulas e leituras), pra ficar
    // harmônico: o menor que cabe na largura das células e na altura.
    // Alturas em múltiplos do valor v: leitura ≈ 2,07v, rótulo da cúpula
    // ≈ 0,76v, vão entre linhas 0,35v.
    const coef = 0.76 + (top.length ? 2.42 : 0) + rows.length * 2.07 + Math.max(0, rows.length - 1) * 0.35;
    rDome = Math.min(rDome, side.h * 0.3);
    const cellLimits = [rDome * 0.62];
    if (rows.length) cellLimits.push((side.w / rows[0].length) * 0.36);
    if (top.length) cellLimits.push((midW / top.length) * 0.36);
    const valuePx = Math.max(14, Math.min(...cellLimits, (side.h * 0.92 - rDome * 1.08) / coef));
    const labelPx = Math.max(11, valuePx * 0.4);
    const unitPx = Math.max(10, valuePx * 0.36);
    const fonts = { valuePx, labelPx, unitPx };

    // Altura que cada faixa precisa de fato; o que sobra vira vãos iguais
    // (sem faixa vazia sobrando embaixo nem cúpula grudada no fundo).
    const domeH = rDome * 1.08 + labelPx * 1.9;
    const readH = valuePx + unitPx * 1.3 + labelPx * 1.5;
    const rowGap = valuePx * 0.35;
    const topH = top.length ? readH + rowGap : 0;
    // Sem o par de cima, as barras ganham um pouco mais que as cúpulas.
    const midH = top.length ? topH + domeH : Math.min(side.h * 0.62, domeH * 1.6 + labelPx * 1.5);
    const readTotal = rows.length ? rows.length * readH + (rows.length - 1) * rowGap : 0;
    const gap = Math.max(0, (side.h - midH - readTotal) / 3);
    const tempsBox = { x: side.x, y: side.y + gap, w: side.w, h: midH };
    const readY = tempsBox.y + midH + gap;
    this._hits = [];

    // ---- Conta-giros ----
    const rTach = Math.min(tachBox.w / 2 / TACH_HALF_W, tachBox.h / TACH_H);
    const cx = tachBox.x + tachBox.w / 2;
    const cy = tachBox.y + (tachBox.h - rTach * TACH_H) / 2 + rTach * TACH_TOP;
    this._tach(cx, cy, rTach);

    // ---- Faixa do meio: MAP | ÁGUA | AR | TPS ----
    const tb = tempsBox;
    const barH = tb.h;
    const map = this._either(this.speeduinoMap, this.obdMap, COLOR_GREEN);
    this._verticalBar(tb.x, tb.y, barW, barH, 'MAP',
      fmt(map.v), 'kPa', map.v != null ? map.v / 105 : 0, map.color, fonts);
    const tpsV = this.speeduinoTps ?? this.obdTps;
    const tps = this._either(this.speeduinoTps, this.obdTps, tpsColor(tpsV));
    this._verticalBar(tb.x + tb.w - barW, tb.y, barW, barH, 'TPS',
      fmt(tps.v), '%', tps.v != null ? tps.v / 100 : 0, tps.color, fonts);

    // Par de consumo no vão entre as barras, em cima das cúpulas.
    const midX = tb.x + barW + pad;
    top.forEach((item, i) => {
      const cellW = midW / top.length;
      this._readout(midX + cellW * (i + 0.5), tb.y, readH, item, fonts, cellW);
    });

    // Cúpulas embaixo do par (ou centradas na faixa, sem ele).
    const domeBaseY = top.length
      ? tb.y + topH + rDome * 1.08
      : tb.y + (tb.h - domeH) / 2 + rDome * 1.08;
    const domeX1 = midX + domeCellW / 2;
    const domeX2 = midX + domeCellW * 1.5;
    // Água e ar seguem a fonte de quem mandou: se for a Speeduino e ela
    // caiu, ficam cinza também.
    const coolantFromSd = this.coolantTemp == null;
    const iatFromSd = this.intakeAirTemp == null;
    this._domeGauge(domeX1, domeBaseY, rDome, 'ÁGUA',
      fmt(this.shownCoolant), '°C',
      // Faixa 60-120°C, não 0-130: abaixo de 60 é só "ainda esquentando"
      // (mesmo corte do azul/frio do coolantColor) e não interessa pela
      // posição, só pela cor — dá mais resolução justo na faixa que se
      // observa de verdade dirigindo (60-105, normal até o limiar de alerta).
      this.shownCoolant != null ? (this.shownCoolant - 60) / 60 : 0,
      coolantFromSd ? this._sd(coolantColor(this.shownCoolant)) : coolantColor(this.shownCoolant), fonts);
    this._domeGauge(domeX2, domeBaseY, rDome, 'AR ADM.',
      fmt(this.shownIat), '°C',
      // Faixa 10-60°C — limites dados pelo usuário.
      this.shownIat != null ? (this.shownIat - 10) / 50 : 0,
      iatFromSd ? this._sd(intakeAirColor(this.shownIat)) : intakeAirColor(this.shownIat), fonts);

    // ---- Faixa de baixo: Consumo | Ponto | Flex | Baro | IAC | Ventoinha ----
    rows.forEach((row, r) => {
      const y = readY + r * (readH + rowGap);
      const cellW = side.w / row.length;
      row.forEach((item, i) => {
        this._readout(side.x + cellW * (i + 0.5), y, readH, item, fonts, cellW);
      });
    });
  }

  /** top: par de consumo (só com VSS configurado ou GPS — sem velocidade
   * não há km/l). bottom: o resto. Com a Speeduino: Flex só se habilitado na tune
   * (desconhecido = mostra). Sem ela, só o que o OBD2 do carro tem: ponto,
   * baro, flex (PID 52) e os trims — IAC não existe no OBD2 padrão. A
   * ventoinha virou uma luz na barra inferior (app.js), não ocupa leitura. */
  _readoutItems() {
    const top = this.vssEnabled === true || this.speedGps ? [this._consumptionItem(), this._tripItem()] : [];
    const items = [];
    const sdOn = this.speeduinoInUse;
    if (sdOn || this.obdAdvance != null) {
      const a = this._either(this.speeduinoAdvance, this.obdAdvance, COLOR_GREEN);
      items.push({ label: 'PONTO', value: fmt(a.v), unit: '°', color: a.color });
    }
    if ((sdOn && this.flexEnabled !== false) || this.obdFlexPct != null) {
      const f = this._either(this.speeduinoFlexPct, this.obdFlexPct, COLOR_GREEN);
      items.push({ label: 'FLEX', value: fmt(f.v), unit: '% etanol', color: f.color });
    }
    if (sdOn || this.obdBaro != null) {
      const b = this._either(this.speeduinoBaro, this.obdBaro, COLOR_GREEN);
      items.push({ label: 'BARO', value: fmt(b.v), unit: 'kPa', color: b.color });
    }
    // Trims de combustível do OBD2: quanto a injeção original está corrigindo
    // (curto prazo, e o longo prazo embaixo). Positivo = enriquecendo.
    if (this.obdStft != null || this.obdLtft != null) {
      const sign = (x) => (x == null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(0)}`);
      items.push({ label: 'TRIM', value: sign(this.obdStft), unit: `% · longo ${sign(this.obdLtft)}%`, color: COLOR_GREEN });
    }
    // IAC só com controle de lenta por válvula (passo ou PWM).
    if (this.iacMode) {
      items.push({
        label: 'IAC', value: fmt(this.speeduinoIdle),
        unit: this.iacMode === 'stepper' ? 'passos' : '%', color: this._sd(COLOR_GREEN),
      });
    }
    return { top, bottom: items };
  }

  /** Média desde o último abastecimento — tocar pede pra zerar. */
  _tripItem() {
    const km = this.tripKm >= 10 ? this.tripKm.toFixed(0) : this.tripKm.toFixed(1);
    return {
      key: 'trip', label: 'MÉDIA',
      value: this.tripAvgKml != null ? (this.tripAvgKml >= 99.5 ? '99+' : this.tripAvgKml.toFixed(1)) : '—',
      unit: `km/l · ${km} km`, color: COLOR_GREEN,
    };
  }

  /** Parado (< 5 km/h): L/h. Andando: km/l instantâneo (∞ no corte de
   * combustível). Sem a vazão do bico nas Configurações, avisa. */
  _consumptionItem() {
    const item = { label: 'CONSUMO', value: '—', unit: 'km/l', color: this._sd(COLOR_GREEN) };
    if (this.fuelLphAvg == null) {
      if (this.speeduinoRpm != null) item.unit = 'defina o bico';
      return item;
    }
    if (this.speedAvg < 5) {
      item.value = this.fuelLphAvg.toFixed(1);
      item.unit = 'L/h';
    } else if (this.fuelLphAvg < 0.05) {
      item.value = '∞';
    } else {
      const kml = (this.speedAvg * (this.speedGps ? 1 : this.distFactor)) / this.fuelLphAvg;
      item.value = kml >= 99.5 ? '99+' : kml.toFixed(1);
    }
    return item;
  }

  /** Conta-giros: ponteiro + zonas coloridas de fundo (verde/amarelo/
   * vermelho) + marcações numeradas, como um tacômetro de painel de verdade.
   * Velocidade em dígitos no centro, RPM em dígitos acima dela e o lambda
   * no vão de baixo. Ocupa de cy - r*TACH_TOP até cy + r*(TACH_H - TACH_TOP),
   * e r*TACH_HALF_W pra cada lado (o aro com a espessura do arco). */
  _tach(cx, cy, r) {
    const ctx = this.ctx;
    const startDeg = 135;
    const sweepDeg = 270;
    const arcWidth = r * 0.09;

    // Zonas de fundo: verde até 4000, amarelo até 5500, vermelho até 7000.
    const zones = [
      { from: 0, to: RPM_YELLOW / RPM_MAX, color: COLOR_GREEN },
      { from: RPM_YELLOW / RPM_MAX, to: RPM_RED / RPM_MAX, color: COLOR_YELLOW },
      { from: RPM_RED / RPM_MAX, to: 1, color: COLOR_RED },
    ];
    ctx.lineWidth = arcWidth;
    ctx.lineCap = 'butt';
    for (const z of zones) {
      ctx.strokeStyle = z.color;
      ctx.globalAlpha = 0.35;
      ctx.beginPath();
      ctx.arc(cx, cy, r, ((startDeg + sweepDeg * z.from) * Math.PI) / 180, ((startDeg + sweepDeg * z.to) * Math.PI) / 180);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Marcações numeradas 0-7 (x1000 rpm).
    ctx.fillStyle = COLOR_LABEL;
    ctx.font = `${Math.round(r * 0.13)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 7; i++) {
      const deg = startDeg + sweepDeg * (i / 7);
      const tickOuter = polar(cx, cy, r * 1.02, deg);
      const tickInner = polar(cx, cy, r * 0.9, deg);
      ctx.strokeStyle = i * 1000 > RPM_RED ? COLOR_RED : 'rgba(255,255,255,0.4)';
      ctx.lineWidth = r * 0.02;
      ctx.beginPath();
      ctx.moveTo(tickInner.x, tickInner.y);
      ctx.lineTo(tickOuter.x, tickOuter.y);
      ctx.stroke();
      const labelPos = polar(cx, cy, r * 0.78, deg);
      ctx.fillText(String(i), labelPos.x, labelPos.y);
    }
    ctx.textBaseline = 'alphabetic';

    // Ponteiro — sai de uma "zona de segurança" ao redor do centro (onde
    // ficam os dígitos) até perto do aro.
    const rpmFrac = clamp01((this.shownRpm ?? 0) / RPM_MAX);
    const needleDeg = startDeg + sweepDeg * rpmFrac;
    const needleColor = this.rpm == null ? this._sd(rpmColor(this.shownRpm)) : rpmColor(this.shownRpm);
    const inner = polar(cx, cy, r * 0.62, needleDeg);
    const outer = polar(cx, cy, r * 0.85, needleDeg);
    ctx.strokeStyle = needleColor;
    ctx.lineWidth = r * 0.05;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(inner.x, inner.y);
    ctx.lineTo(outer.x, outer.y);
    ctx.stroke();
    ctx.fillStyle = needleColor;
    ctx.beginPath();
    ctx.arc(inner.x, inner.y, r * 0.045, 0, Math.PI * 2);
    ctx.fill();

    ctx.textAlign = 'center';
    // RPM em dígitos, acima da velocidade.
    ctx.fillStyle = needleColor;
    ctx.font = `bold ${Math.round(r * 0.2)}px sans-serif`;
    ctx.fillText(this.shownRpm != null ? String(this.shownRpm) : '—', cx, cy - r * 0.24);
    ctx.fillStyle = COLOR_UNIT;
    ctx.font = `${Math.round(r * 0.09)}px sans-serif`;
    ctx.fillText('rpm', cx, cy - r * 0.1);

    // Velocidade em dígitos, o destaque do centro do mostrador.
    const speedCol = this.shownSpeed != null ? speedColor(this.shownSpeed) : COLOR_TEXT;
    ctx.fillStyle = this.speed == null ? this._sd(speedCol) : speedCol;
    ctx.font = `bold ${Math.round(r * 0.38)}px sans-serif`;
    ctx.fillText(this.shownSpeed != null ? String(Math.round(this.shownSpeed)) : '—', cx, cy + r * 0.27);
    ctx.fillStyle = COLOR_UNIT;
    ctx.font = `${Math.round(r * 0.1)}px sans-serif`;
    ctx.fillText(this.speed == null && this.speedGps ? 'km/h · GPS' : 'km/h', cx, cy + r * 0.41);

    // Lambda no vão de baixo, entre o "0" e o "7": valor grande colorido
    // pela distância do alvo, e o alvo da tune embaixo.
    // Sem Speeduino, a sonda do OBD2: wideband em lambda; sonda comum em
    // volts (não dá lambda, só rico/pobre).
    const lamSd = this.speeduinoLambda;
    const lam = lamSd ?? this.obdLambda;
    const target = this.speeduinoLambdaTarget ?? this.obdLambdaTarget;
    const lamCol = lambdaColor(lam);
    ctx.font = `bold ${Math.round(r * 0.21)}px sans-serif`;
    if (lam == null && this.obdO2V != null) {
      ctx.fillStyle = COLOR_TEXT;
      ctx.fillText(`${this.obdO2V.toFixed(2)} V`, cx, cy + r * 0.69);
      ctx.fillStyle = COLOR_LABEL;
      ctx.font = `${Math.round(r * 0.095)}px sans-serif`;
      ctx.fillText(this.obdO2V > 0.45 ? 'sonda · rico' : 'sonda · pobre', cx, cy + r * 0.86);
      return;
    }
    ctx.fillStyle = lamSd != null ? this._sd(lamCol) : lamCol;
    ctx.fillText(lam != null ? lam.toFixed(2) : '—', cx, cy + r * 0.69);
    ctx.fillStyle = COLOR_LABEL;
    ctx.font = `${Math.round(r * 0.095)}px sans-serif`;
    ctx.fillText(target != null ? `λ  alvo ${target.toFixed(2)}` : 'λ', cx, cy + r * 0.86);
  }

  /** Cúpula (meio-círculo, flat pra baixo) — água e ar admissão. (cx, cy)
   * é o centro da base; o rótulo vai embaixo dela. */
  _domeGauge(cx, cy, r, label, value, unit, fraction, color, fonts) {
    const ctx = this.ctx;
    const arcWidth = r * 0.14;
    fraction = clamp01(fraction);

    ctx.fillStyle = COLOR_GAUGE_BG;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.08, Math.PI, Math.PI * 2);
    ctx.closePath();
    ctx.fill();

    ctx.lineCap = 'round';
    ctx.strokeStyle = COLOR_ARC_BG;
    ctx.lineWidth = arcWidth;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.9, Math.PI, Math.PI * 2);
    ctx.stroke();

    if (fraction > 0) {
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.9, Math.PI, Math.PI + Math.PI * fraction);
      ctx.stroke();
    }

    ctx.textAlign = 'center';
    ctx.fillStyle = color;
    ctx.font = `bold ${Math.round(fonts.valuePx)}px sans-serif`;
    ctx.fillText(value, cx, cy - fonts.unitPx * 1.25);
    ctx.fillStyle = COLOR_UNIT;
    ctx.font = `${Math.round(fonts.unitPx)}px sans-serif`;
    ctx.fillText(unit, cx, cy - fonts.unitPx * 0.15);
    ctx.fillStyle = COLOR_LABEL;
    ctx.font = `${Math.round(fonts.labelPx)}px sans-serif`;
    ctx.fillText(label, cx, cy + fonts.labelPx * 1.35);
  }

  /** Leitura sem arco, mesma tipografia da cúpula: valor, unidade embaixo,
   * rótulo por último. */
  _readout(cx, y, h, item, fonts, cellW = 0) {
    const ctx = this.ctx;
    if (item.key) this._hits.push({ key: item.key, x0: cx - cellW / 2, x1: cx + cellW / 2, y0: y, y1: y + h });
    const { valuePx, labelPx, unitPx } = fonts;
    const blockH = valuePx + unitPx * 1.3 + labelPx * 1.5;
    const top = y + (h - blockH) / 2;
    const valueBase = top + valuePx * 0.85;

    ctx.textAlign = 'center';
    ctx.fillStyle = item.color;
    ctx.font = `bold ${Math.round(valuePx)}px sans-serif`;
    ctx.fillText(item.value, cx, valueBase);
    ctx.fillStyle = COLOR_UNIT;
    ctx.font = `${Math.round(unitPx)}px sans-serif`;
    ctx.fillText(item.unit, cx, valueBase + unitPx * 1.3);
    ctx.fillStyle = COLOR_LABEL;
    ctx.font = `${Math.round(labelPx)}px sans-serif`;
    ctx.fillText(item.label, cx, valueBase + unitPx * 1.3 + labelPx * 1.5);
  }

  /** Barra vertical que enche de baixo pra cima (nível). Rótulo em cima,
   * valor embaixo — mesmos tamanhos das cúpulas. */
  _verticalBar(x, y, w, h, label, value, unit, fraction, color, fonts) {
    const ctx = this.ctx;
    const labelH = fonts.labelPx * 1.5;
    const valueH = fonts.valuePx * 0.8 + fonts.unitPx * 1.4;
    const trackY = y + labelH;
    const trackH = Math.max(4, h - labelH - valueH);
    const trackBottom = trackY + trackH;
    const radius = Math.min(8, w * 0.15);
    fraction = clamp01(fraction);

    ctx.textAlign = 'center';
    ctx.fillStyle = COLOR_LABEL;
    ctx.font = `${Math.round(fonts.labelPx)}px sans-serif`;
    ctx.fillText(label, x + w / 2, y + fonts.labelPx);

    ctx.fillStyle = COLOR_GAUGE_BG;
    ctx.beginPath();
    ctx.roundRect(x, trackY, w, trackH, radius);
    ctx.fill();

    const fillH = trackH * fraction;
    if (fillH > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x, trackY, w, trackH, radius);
      ctx.clip();
      ctx.fillStyle = color;
      ctx.fillRect(x, trackBottom - fillH, w, fillH);
      ctx.restore();
    }

    const valueSize = Math.min(fonts.valuePx * 0.8, w * 0.5);
    ctx.fillStyle = color;
    ctx.font = `bold ${Math.round(valueSize)}px sans-serif`;
    ctx.fillText(value, x + w / 2, trackBottom + valueSize * 1.0);
    ctx.fillStyle = COLOR_UNIT;
    ctx.font = `${Math.round(fonts.unitPx)}px sans-serif`;
    ctx.fillText(unit, x + w / 2, trackBottom + valueSize * 1.0 + fonts.unitPx * 1.2);
  }
}

