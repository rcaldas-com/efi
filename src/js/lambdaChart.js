// Gráfico de lambda em tempo real — porte pixel a pixel do
// LambdaChartView.java (Canvas do Android → Canvas 2D do navegador, a API é
// deliberadamente parecida). Mesma escala Y fixa (0,7–1,3), mesmas cores por
// faixa, mesmas linhas de referência, mesmo limite de 100 pontos. Mais o
// modo 'volts' pra sonda comum (OBD2 de carro sem wideband).

const MAX_POINTS = 100;

// Duas escalas: lambda (wideband, escala do Android) e tensão da sonda comum
// (narrowband, 0–1 V: acima de ~0,45 V rico, abaixo pobre — não dá lambda,
// só o lado; é o que um carro original sem wideband tem, ex. Citroën C3).
const SCALES = {
  lambda: {
    min: 0.7, max: 1.3, step: 0.1, digits: 1, fmt: (v) => v.toFixed(3),
    refs: [{ v: 0.9, color: '#FF9800', label: '0.9' }, { v: 1.1, color: '#2196F3', label: '1.10' }],
  },
  volts: {
    min: 0, max: 1.0, step: 0.1, digits: 1, fmt: (v) => `${v.toFixed(2)} V`,
    refs: [{ v: 0.45, color: '#81C784', label: '0.45 V' }],
  },
};

const COLOR_STOICH = '#81C784';
const COLOR_RICH = '#64B5F6';
const COLOR_LEAN = '#FFD54F';
const COLOR_EXTREME = '#EF5350';
const COLOR_STOICH_LINE = '#4CAF50';
const COLOR_RICH_LINE = '#2196F3';
const COLOR_LEAN_LINE = '#FFC107';
const COLOR_EXTREME_LINE = '#F44336';
const COLOR_BG = '#16213E';

const MARGIN_LEFT = 60;
const MARGIN_RIGHT = 10;
const MARGIN_TOP = 8;
const MARGIN_BOTTOM = 8;

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function withAlpha(hex, alpha01) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r},${g},${b},${alpha01})`;
}

// Faixas do lambda, no gráfico e no painel (dadas pelo usuário, 01/2027; não
// são as do Android): verde 0,95–1,05, azul abaixo (rico), amarelo acima
// (pobre), vermelho abaixo de 0,82 ou acima de 1,18.
export function lambdaZone(lambda) {
  if (lambda < 0.82 || lambda > 1.18) return 'extremo';
  if (lambda < 0.95) return 'rico';
  if (lambda > 1.05) return 'pobre';
  return 'ok';
}
const LINE_COLORS = { ok: COLOR_STOICH_LINE, rico: COLOR_RICH_LINE, pobre: COLOR_LEAN_LINE, extremo: COLOR_EXTREME_LINE };
const TEXT_COLORS = { ok: COLOR_STOICH, rico: COLOR_RICH, pobre: COLOR_LEAN, extremo: COLOR_EXTREME };

// Sonda comum: alta = rico (azul), baixa = pobre (amarelo), meio = troca.
function voltsColor(v, line) {
  if (v == null) return line ? COLOR_STOICH_LINE : COLOR_STOICH;
  if (v > 0.6) return line ? COLOR_RICH_LINE : COLOR_RICH;
  if (v < 0.3) return line ? COLOR_LEAN_LINE : COLOR_LEAN;
  return line ? COLOR_STOICH_LINE : COLOR_STOICH;
}

function lineColorFor(lambda) {
  return lambda == null ? COLOR_STOICH_LINE : LINE_COLORS[lambdaZone(lambda)];
}

function textColorFor(lambda) {
  return lambda == null ? COLOR_STOICH : TEXT_COLORS[lambdaZone(lambda)];
}

function lastNonNull(arr) {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i] != null) return arr[i];
  }
  return null;
}

export class LambdaChartView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.seriesLambda1 = [];
    this.seriesLambda2 = [];
    this.mode = 'lambda';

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

  /** Recebe lambda (pra plotar) — corrente fica disponível pra uso futuro
   * (anotação), mesma assinatura do addData(lambda1, lambda2, current1,
   * current2) do Android, mas hoje só lambda é desenhado. */
  addData(lambda1, lambda2) {
    this.seriesLambda1.push(lambda1);
    this.seriesLambda2.push(lambda2);
    while (this.seriesLambda1.length > MAX_POINTS) this.seriesLambda1.shift();
    while (this.seriesLambda2.length > MAX_POINTS) this.seriesLambda2.shift();
    this._draw();
  }

  clearData() {
    this.seriesLambda1 = [];
    this.seriesLambda2 = [];
    this._draw();
  }

  /** 'lambda' (wideband) ou 'volts' (sonda comum). Trocar limpa a série. */
  setMode(mode) {
    const m = mode === 'volts' ? 'volts' : 'lambda';
    if (m === this.mode) return;
    this.mode = m;
    this.clearData();
  }

  get _scale() { return SCALES[this.mode]; }

  _y(val, chartTop, chartH) {
    const { min, max } = this._scale;
    const c = Math.max(min, Math.min(max, val));
    return chartTop + chartH * (1 - (c - min) / (max - min));
  }

  _colors(v) {
    return this.mode === 'volts'
      ? { line: voltsColor(v, true), text: voltsColor(v, false) }
      : { line: lineColorFor(v), text: textColorFor(v) };
  }

  _draw() {
    const ctx = this.ctx;
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    const chartLeft = MARGIN_LEFT;
    const chartRight = w - MARGIN_RIGHT;
    const chartTop = MARGIN_TOP;
    const chartBottom = h - MARGIN_BOTTOM;
    const chartW = chartRight - chartLeft;
    const chartH = chartBottom - chartTop;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = COLOR_BG;
    ctx.fillRect(0, 0, w, h);

    // Grade e linhas de referência da escala ativa.
    const sc = this._scale;
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.lineWidth = 0.5;
    ctx.font = '13px sans-serif';
    ctx.fillStyle = '#999999';
    ctx.textAlign = 'right';
    const steps = Math.round((sc.max - sc.min) / sc.step);
    for (let i = 0; i <= steps; i++) {
      const val = sc.min + i * sc.step;
      const y = this._y(val, chartTop, chartH);
      ctx.beginPath();
      ctx.moveTo(chartLeft, y);
      ctx.lineTo(chartRight, y);
      ctx.stroke();
      ctx.fillText(val.toFixed(sc.digits), chartLeft - 6, y + 4);
    }

    for (const ref of sc.refs) {
      const y = this._y(ref.v, chartTop, chartH);
      ctx.save();
      ctx.setLineDash([10, 6]);
      ctx.strokeStyle = ref.color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(chartLeft, y);
      ctx.lineTo(chartRight, y);
      ctx.stroke();
      ctx.restore();
      ctx.textAlign = 'left';
      ctx.font = '11px sans-serif';
      ctx.fillStyle = ref.color;
      ctx.fillText(ref.label, chartRight - ctx.measureText(ref.label).width - 4, y - 4);
    }

    const lastL1 = lastNonNull(this.seriesLambda1);
    const lastL2 = lastNonNull(this.seriesLambda2);
    const { line: color1Line, text: color1Text } = this._colors(lastL1);
    const { line: color2Line, text: color2Text } = this._colors(lastL2);

    if (this.seriesLambda1.length) {
      this._drawSeriesWithFill(this.seriesLambda1, color1Line, chartLeft, chartTop, chartW, chartH, chartBottom);
    }
    if (this.seriesLambda2.length) {
      this._drawSeriesWithFill(this.seriesLambda2, color2Line, chartLeft, chartTop, chartW, chartH, chartBottom);
    }

    // Anotações centralizadas
    const centerX = chartLeft + chartW / 2;
    let annotY = chartTop + 36;
    ctx.font = 'bold 28px sans-serif';
    ctx.textAlign = 'center';

    if (lastL1 != null) {
      this._drawAnnotationCentered(`B1: ${sc.fmt(lastL1)}`, centerX, annotY, color1Text);
      annotY += 40;
    }
    if (lastL2 != null) {
      this._drawAnnotationCentered(`B2: ${sc.fmt(lastL2)}`, centerX, annotY, color2Text);
    }
  }

  _drawSeriesWithFill(series, lineColor, chartLeft, chartTop, chartW, chartH, chartBottom) {
    const ctx = this.ctx;
    const count = series.length;
    let started = false;
    let firstX = 0;
    let lastX = 0;
    const path = new Path2D();

    for (let i = 0; i < count; i++) {
      const val = series[i];
      if (val == null) continue;
      const x = chartLeft + (chartW * i) / Math.max(1, MAX_POINTS - 1);
      const y = this._y(val, chartTop, chartH);
      if (!started) {
        path.moveTo(x, y);
        firstX = x;
        started = true;
      } else {
        path.lineTo(x, y);
      }
      lastX = x;
    }

    if (!started) return;

    const fillPath = new Path2D(path);
    fillPath.lineTo(lastX, chartBottom);
    fillPath.lineTo(firstX, chartBottom);
    fillPath.closePath();
    ctx.fillStyle = withAlpha(lineColor, 30 / 255);
    ctx.fill(fillPath);

    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke(path);
  }

  _drawAnnotationCentered(text, centerX, y, color) {
    const ctx = this.ctx;
    const metrics = ctx.measureText(text);
    const pad = 10;
    const x = centerX - metrics.width / 2;
    ctx.fillStyle = 'rgba(0,0,0,0.8)';
    ctx.beginPath();
    ctx.roundRect(x - pad, y - 30, metrics.width + pad * 2, 40, 6);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.fillText(text, centerX, y);
  }
}
