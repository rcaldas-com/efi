// Calibração do acelerador (TPS): medir o pedal solto e no fundo, conferir se
// faz sentido e decidir qual calibração fica quando a tune é gravada. Sem DOM
// e sem escrita: quem grava na ECU é o tuneWriter.js, a tela é o tpsPanel.js.
//
// ADC de 0 a 255 (5 V = 255). A ECU mostra 0% até tpsMin e 100% a partir de
// tpsMax; 1 passo vale ~0,5% de TPS. O avanço da lenta usa TPS < 1,5% e o
// cutoff < 2%: pedal solto tem de dar 0% cravado, por isso a folga de 1 passo.

/** Onde fica na tune (speeduino 202501: tpsMin/tpsMax, U08). */
export const TPS_PAGINA = 1;
export const TPS_MIN = 44;
export const TPS_MAX = 45;

/** Curso mínimo (ADC) pra calibração fazer sentido. */
export const CURSO_MIN = 100;
/** Variação máxima (passos) durante a captura. */
export const VARIACAO_MAX = 3;
const CAPTURA_MS = 1000;
const AMOSTRAS_MIN = 5;

// Omega Motronic M1.5.1, pelo esquema: 0,4–1,0 V solto, 4,3–5,0 V no fundo.
const FAIXA_FECHADO = [20, 51];
const FAIXA_ABERTO = [219, 255];

export const volts = (adc) => `${((adc * 5) / 255).toFixed(2).replace('.', ',')} V`;

export function mediana(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

export const lerTps = (pagina) => ({ min: pagina[TPS_MIN], max: pagina[TPS_MAX] });
export const plausivel = (c) => !!c && c.max - c.min >= CURSO_MIN;

export function erroMotor(d) {
  if (d?.rpm == null) return 'não consegui ler a rotação da ECU';
  if (d.rpm > 0) return `o motor está ligado (${d.rpm} rpm) — desligue o motor e deixe só a ignição ligada`;
  return null;
}

/** ~1 s de leituras com o pedal parado → ADC (mediana). ler: () => dados ao
 * vivo. Lança se o motor ligar, a ECU não responder ou o pedal se mexer. */
export async function capturar(ler, { sleep, agora = () => Date.now() } = {}) {
  const dormir = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const xs = [];
  const fim = agora() + CAPTURA_MS;
  while (agora() < fim) {
    const d = await ler();
    if (d?.rpm > 0) throw new Error(erroMotor(d));
    if (d?.tpsADC != null) xs.push(d.tpsADC);
    await dormir(30);
  }
  if (xs.length < AMOSTRAS_MIN) throw new Error('a ECU não respondeu direito durante a captura — tente de novo');
  const variou = Math.max(...xs) - Math.min(...xs);
  if (variou > VARIACAO_MAX) {
    throw new Error(`a leitura variou ${variou} passos (máximo ${VARIACAO_MAX}) — segure o pedal parado e capture de novo`);
  }
  return mediana(xs);
}

/** Medidas → { erro } ou { min, max, avisos }. */
export function avaliar(fechado, aberto) {
  const curso = aberto - fechado;
  // Diferença negativa dentro do ruído é pedal que não se mexeu, não fio trocado.
  if (curso < -VARIACAO_MAX) {
    return { erro: `sinal invertido: o valor caiu ao pisar (${fechado} → ${aberto}). A alimentação e o terra do sensor estão trocados: corrija a fiação` };
  }
  if (curso < CURSO_MIN) {
    return { erro: `o sinal andou só ${curso} passos (mínimo ${CURSO_MIN}): o pedal não foi até o fundo, ou há problema no sensor ou na fiação` };
  }
  const avisos = [];
  if (fechado < FAIXA_FECHADO[0] || fechado > FAIXA_FECHADO[1]) {
    avisos.push(`Pedal solto em ${volts(fechado)}: no Omega o normal é de 0,4 a 1,0 V. Em outro carro pode estar certo; no Omega, confira o batente da borboleta e o sensor.`);
  }
  if (aberto < FAIXA_ABERTO[0] || aberto > FAIXA_ABERTO[1]) {
    avisos.push(`Pedal no fundo em ${volts(aberto)}: no Omega o normal é de 4,3 a 5,0 V. Em outro carro pode estar certo; no Omega, confira se a borboleta abre toda.`);
  }
  return { min: fechado + 1, max: aberto - 1, avisos };
}

/**
 * Gravar a tune não pode desfazer a calibração: a base traz a do carro em que
 * ela foi feita. Vale, nesta ordem, a que está na ECU (site ou TunerStudio),
 * a salva no carro e, por último, a da base.
 * @returns {{ origem: 'ecu'|'salva'|'base', valor: {min,max}|null, texto: string }}
 *   valor = o que escrever; null = deixa como está (ecu) ou como veio (base).
 */
export function escolherTps(ecu, salva, base) {
  const f = (c) => `${c.min} a ${c.max}`;
  if (plausivel(ecu)) return { origem: 'ecu', valor: null, texto: `✓ acelerador: mantida a calibração que já está na ECU (${f(ecu)})` };
  if (salva && salva.max > salva.min) {
    return {
      origem: 'salva',
      valor: { min: salva.min, max: salva.max },
      texto: `✓ acelerador: a ECU está sem calibração válida (${f(ecu)}); usando a salva no carro (${f(salva)})`,
    };
  }
  return {
    origem: 'base',
    valor: null,
    texto: `⚠ acelerador: a ECU está sem calibração válida (${f(ecu)}) e não há calibração salva; ${base
      ? `usando a da tune aprovada (${f(base)}), que pode ser de outro carro`
      : 'a tune aprovada também não traz uma'}. É preciso calibrar o acelerador`,
  };
}
