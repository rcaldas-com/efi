// Códigos de falha (DTC) do OBD2: decodificação das respostas dos modos 03
// (confirmados), 07 (pendentes) e 0A (permanentes) do ELM327, e descrição em
// português dos mais comuns. Sem DOM nem serial: a conversa com o adaptador
// está no elm327.js e a tela no app.js.

const LETRA = ['P', 'C', 'B', 'U'];

/** Dois bytes em hexa ("0121") → código ("P0121"). */
export function dtcCode(hex) {
  const a = parseInt(hex[0], 16);
  return `${LETRA[a >> 2]}${a & 3}${hex.slice(1)}`;
}

/** Protocolo do ATDPN ("A6", "3") é CAN? null = não sei. */
export function isCanProtocol(protocol) {
  const p = protocol?.slice(-1);
  if (!p) return null;
  if ('6789BC'.includes(p)) return true;
  return '12345'.includes(p) ? false : null;
}

/** Códigos de uma mensagem já sem o byte do modo; null = incompleta. No CAN
 * vem o nº de códigos antes deles; nos outros protocolos são só os pares, com
 * 0000 completando a linha. Sem saber o protocolo, decide pelo tamanho. */
function codesOf(body, can) {
  let pairs = body;
  let n = null;
  if (can ?? body.length % 4 === 2) {
    n = parseInt(body.slice(0, 2), 16);
    pairs = body.slice(2);
    if (Number.isNaN(n) || pairs.length < n * 4) return null;
    pairs = pairs.slice(0, n * 4);
  } else if (pairs.length % 4) return null;
  return (pairs.match(/.{4}/g) ?? []).filter((x) => x !== '0000').map(dtcCode);
}

/**
 * Resposta crua do ELM327 (com as quebras de linha) ao modo 03, 07 ou 0A.
 * Pode vir em várias linhas: mais de 3 códigos, mais de uma ECU, ou mensagem
 * CAN em pedaços ("00A", "0:…", "1:…").
 * @returns {{ state: 'ok'|'none'|'error', codes: string[] }} none = NO DATA
 *   (nenhum código, ou a ECU não tem o modo); error = resposta incompleta ou
 *   que não deu pra entender.
 */
export function parseDtcs(raw, mode, can = null) {
  const reply = (parseInt(mode, 16) + 0x40).toString(16).toUpperCase();
  const lines = String(raw ?? '').toUpperCase().split(/[\r\n>]+/)
    .map((l) => l.replace(/\s/g, '').replace(/^SEARCHING\.*/, '').replace(/^BUSINIT:?\.*(OK)?/, ''))
    .filter(Boolean);
  const messages = [];
  const multi = []; // CAN em pedaços: { len, data, next }
  let bad = !String(raw ?? '').includes('>');
  let noData = false;
  for (const l of lines) {
    if (l === 'NODATA') noData = true;
    else if (/^[0-9A-F]{3}$/.test(l)) multi.push({ len: parseInt(l, 16) * 2, data: '', next: 0 });
    else if (/^[0-9A-F]:[0-9A-F]+$/.test(l)) {
      const m = multi.find((x) => x.next === parseInt(l[0], 16) && x.data.length < x.len);
      if (m) { m.data += l.slice(2); m.next = (m.next + 1) & 0xF; } else bad = true;
    } else if (l.startsWith(reply) && /^[0-9A-F]+$/.test(l)) messages.push(l);
    else bad = true;
  }
  for (const m of multi) {
    if (m.data.length >= m.len && m.data.startsWith(reply)) messages.push(m.data.slice(0, m.len));
    else bad = true;
  }
  const codes = new Set();
  for (const m of messages) {
    const c = codesOf(m.slice(2), can);
    if (c) c.forEach((x) => codes.add(x)); else bad = true;
  }
  if (!messages.length && noData && !bad) return { state: 'none', codes: [] };
  return { state: bad || !messages.length ? 'error' : 'ok', codes: [...codes] };
}

/** Resposta do PID 0101 → { mil, count } somando as ECUs, ou null. */
export function parseMonitorStatus(resp) {
  const all = [...String(resp ?? '').matchAll(/4101([0-9A-F]{2})[0-9A-F]{6}/g)].map((m) => parseInt(m[1], 16));
  if (!all.length) return null;
  return { mil: all.some((a) => a & 0x80), count: all.reduce((n, a) => n + (a & 0x7F), 0) };
}

// ---- Descrições ----

const D = {};
const add = (code, text) => { D[code] = text; };
/** Família de um sensor: códigos seguidos com o mesmo começo. */
const fam = (first, nome, sufixos) => sufixos.forEach((s, i) => {
  if (s) add(`P${String(first + i).padStart(4, '0')}`, `${nome}: ${s}`);
});
const SENSOR = ['falha no circuito', 'sinal fora do esperado', 'sinal baixo', 'sinal alto', 'sinal intermitente'];

fam(100, 'Sensor de fluxo de ar (MAF)', SENSOR);
fam(105, 'Sensor de pressão do coletor (MAP)', SENSOR);
fam(110, 'Temperatura do ar admitido', SENSOR);
fam(115, 'Temperatura da água', SENSOR);
fam(120, 'Posição da borboleta (TPS) A', SENSOR);
fam(176, 'Sensor de etanol (flex)', SENSOR.slice(0, 4));
fam(190, 'Pressão da linha de combustível', SENSOR);
fam(220, 'Posição da borboleta (TPS) B', SENSOR);
fam(325, 'Sensor de detonação 1', SENSOR);
fam(330, 'Sensor de detonação 2', SENSOR);
fam(335, 'Sensor de rotação', SENSOR);
fam(340, 'Sensor de fase do comando', SENSOR);
fam(460, 'Nível de combustível', SENSOR);
fam(500, 'Velocidade do carro (VSS)', ['falha no circuito', 'sinal fora do esperado', 'sinal baixo', 'sinal intermitente ou alto']);
fam(520, 'Pressão do óleo', SENSOR.slice(0, 4));
fam(530, 'Pressão do ar-condicionado', SENSOR.slice(0, 4));
fam(560, 'Tensão da bateria no módulo', ['fora do normal', 'instável', 'baixa', 'alta']);
fam(2100, 'Motor da borboleta', ['circuito aberto', 'fora do esperado', 'sinal baixo', 'sinal alto']);
fam(2120, 'Pedal do acelerador, sensor D', SENSOR);
fam(2125, 'Pedal do acelerador, sensor E', SENSOR);

const SONDA = ['falha no circuito', 'tensão baixa', 'tensão alta', 'resposta lenta', 'sem atividade', 'falha no aquecedor'];
fam(130, 'Sonda antes do catalisador (banco 1)', SONDA);
fam(136, 'Sonda depois do catalisador (banco 1)', SONDA);
fam(150, 'Sonda antes do catalisador (banco 2)', SONDA);
fam(156, 'Sonda depois do catalisador (banco 2)', SONDA);
const AQUECEDOR = ['falha no controle', 'controle em nível baixo', 'controle em nível alto'];
fam(30, 'Aquecedor da sonda antes do catalisador (banco 1)', AQUECEDOR);
fam(36, 'Aquecedor da sonda depois do catalisador (banco 1)', AQUECEDOR);
fam(50, 'Aquecedor da sonda antes do catalisador (banco 2)', AQUECEDOR);
fam(56, 'Aquecedor da sonda depois do catalisador (banco 2)', AQUECEDOR);

for (let c = 1; c <= 8; c++) {
  add(`P020${c}`, `Bico injetor do cilindro ${c}: falha no circuito`);
  add(`P030${c}`, `Falha de combustão no cilindro ${c}`);
  add(`P035${c}`, `Bobina de ignição ${c}: falha no circuito`);
  fam(261 + 3 * (c - 1), `Bico injetor do cilindro ${c}`, ['sinal baixo', 'sinal alto', 'contribuição fora do normal']);
}

Object.assign(D, {
  P0010: 'Variador do comando de admissão: falha no circuito',
  P0011: 'Comando de admissão adiantado demais',
  P0012: 'Comando de admissão atrasado demais',
  P0016: 'Rotação e comando fora de sincronia (correia, corrente ou sensor)',
  P0068: 'Pressão ou fluxo de ar não bate com a borboleta',
  P0125: 'Água fria demais para o controle por sonda',
  P0126: 'Água fria demais para funcionamento estável',
  P0128: 'Motor demora a esquentar (termostato)',
  P0170: 'Correção de mistura com defeito (banco 1)',
  P0171: 'Mistura pobre (banco 1)',
  P0172: 'Mistura rica (banco 1)',
  P0173: 'Correção de mistura com defeito (banco 2)',
  P0174: 'Mistura pobre (banco 2)',
  P0175: 'Mistura rica (banco 2)',
  P0200: 'Bicos injetores: falha no circuito',
  P0217: 'Motor superaquecido',
  P0219: 'Rotação passou do limite',
  P0230: 'Bomba de combustível: falha no circuito de comando',
  P0231: 'Bomba de combustível: tensão baixa',
  P0232: 'Bomba de combustível: tensão alta',
  P0234: 'Pressão do turbo alta demais',
  P0299: 'Pressão do turbo baixa demais',
  P0300: 'Falha de combustão em vários cilindros ou sem cilindro definido',
  P0313: 'Falha de combustão com pouco combustível no tanque',
  P0316: 'Falha de combustão logo depois da partida',
  P0350: 'Bobina de ignição: falha no circuito',
  P0400: 'Recirculação de gases (EGR): fluxo com defeito',
  P0401: 'Recirculação de gases (EGR): fluxo insuficiente',
  P0402: 'Recirculação de gases (EGR): fluxo excessivo',
  P0403: 'Recirculação de gases (EGR): falha no circuito',
  P0420: 'Catalisador com eficiência baixa (banco 1)',
  P0430: 'Catalisador com eficiência baixa (banco 2)',
  P0440: 'Vapores do tanque (canister): sistema com defeito',
  P0441: 'Vapores do tanque (canister): fluxo de purga incorreto',
  P0442: 'Vapores do tanque: vazamento pequeno',
  P0443: 'Válvula de purga do canister: falha no circuito',
  P0444: 'Válvula de purga do canister: circuito aberto',
  P0445: 'Válvula de purga do canister: curto no circuito',
  P0455: 'Vapores do tanque: vazamento grande (confira a tampa)',
  P0456: 'Vapores do tanque: vazamento muito pequeno',
  P0480: 'Ventoinha 1: falha no circuito de comando',
  P0481: 'Ventoinha 2: falha no circuito de comando',
  P0505: 'Controle da marcha lenta com defeito',
  P0506: 'Marcha lenta abaixo do esperado',
  P0507: 'Marcha lenta acima do esperado',
  P0511: 'Atuador da marcha lenta: falha no circuito',
  P0600: 'Falha de comunicação do módulo',
  P0601: 'Módulo da injeção: erro na memória do programa',
  P0602: 'Módulo da injeção: erro de programação',
  P0603: 'Módulo da injeção: memória de adaptação apagada ou com erro',
  P0604: 'Módulo da injeção: erro na memória RAM',
  P0605: 'Módulo da injeção: erro na memória ROM',
  P0606: 'Módulo da injeção: falha no processador',
  P0627: 'Comando da bomba de combustível: circuito aberto',
  P0628: 'Comando da bomba de combustível: sinal baixo',
  P0629: 'Comando da bomba de combustível: sinal alto',
  P0638: 'Atuador da borboleta: fora do esperado',
  P0641: 'Alimentação dos sensores A: circuito aberto',
  P0650: 'Luz da injeção: falha no circuito',
  P0651: 'Alimentação dos sensores B: circuito aberto',
  P0685: 'Relé principal da injeção: circuito de comando aberto',
  P0700: 'O câmbio automático registrou uma falha própria',
  P0705: 'Sensor da posição do câmbio: falha no circuito',
  P0715: 'Rotação de entrada do câmbio: falha no circuito',
  P0720: 'Rotação de saída do câmbio: falha no circuito',
  P0730: 'Câmbio: relação de marcha incorreta',
  P0740: 'Conversor de torque: falha no circuito',
  P2096: 'Mistura pobre medida depois do catalisador (banco 1)',
  P2097: 'Mistura rica medida depois do catalisador (banco 1)',
  P2106: 'Borboleta eletrônica: potência limitada por segurança',
  P2111: 'Borboleta eletrônica travada aberta',
  P2112: 'Borboleta eletrônica travada fechada',
  P2119: 'Corpo de borboleta: fora do esperado',
  P2135: 'Os dois sensores da borboleta não batem entre si',
  P2138: 'Os dois sensores do pedal não batem entre si',
  P2177: 'Mistura pobre fora da marcha lenta (banco 1)',
  P2178: 'Mistura rica fora da marcha lenta (banco 1)',
  P2187: 'Mistura pobre na marcha lenta (banco 1)',
  P2188: 'Mistura rica na marcha lenta (banco 1)',
  P2195: 'Sonda antes do catalisador presa em pobre (banco 1)',
  P2196: 'Sonda antes do catalisador presa em rica (banco 1)',
  P2270: 'Sonda depois do catalisador presa em pobre (banco 1)',
  P2271: 'Sonda depois do catalisador presa em rica (banco 1)',
  P2279: 'Entrada de ar falsa na admissão',
  U0001: 'Rede CAN com defeito',
  U0073: 'Rede de comunicação do carro desligada',
  U0100: 'Sem comunicação com o módulo da injeção',
  U0101: 'Sem comunicação com o módulo do câmbio',
  U0121: 'Sem comunicação com o módulo do ABS',
  U0140: 'Sem comunicação com o módulo da carroceria',
  U0155: 'Sem comunicação com o painel',
  // Peugeot/Citroën (o C3 de 12/2026). Código P1 muda de marca pra marca,
  // por isso a marca vai no texto. P1341: as fontes concordam que é falha de
  // combustão, mas não no cilindro (4, 5 ou vários).
  P1336: 'Em Peugeot/Citroën: falha de combustão sem cilindro definido',
  P1337: 'Em Peugeot/Citroën: falha de combustão no cilindro 1',
  P1338: 'Em Peugeot/Citroën: falha de combustão no cilindro 2',
  P1339: 'Em Peugeot/Citroën: falha de combustão no cilindro 3',
  P1340: 'Em Peugeot/Citroën: falha de combustão no cilindro 4',
  P1341: 'Em Peugeot/Citroën: falha de combustão (o cilindro varia conforme a fonte)',
});

/** Código definido pela marca, e não pela norma? (SAE J2012) */
export function isMakerCode(code) {
  if (code[1] === '1') return true;
  if (code[0] === 'P') return code[1] === '3' && code[2] < '4';
  return code[1] === '2';
}

/** Descrição em português; sempre devolve um texto. */
export function describeDtc(code) {
  return D[code] ?? (isMakerCode(code)
    ? 'Código da marca do carro, sem descrição no app'
    : 'Sem descrição no app');
}

// ---- Leitura completa → lista e texto ----

const TIPOS = [['confirmed', 'confirmado'], ['pending', 'pendente'], ['permanent', 'permanente']];

/** Leitura (Elm327Manager.readDtcs) → um item por código, com os tipos. */
export function dtcItems(r) {
  const by = new Map();
  for (const [k, nome] of TIPOS) {
    for (const c of r[k] ?? []) by.set(c, [...(by.get(c) ?? []), nome]);
  }
  return [...by].map(([code, kinds]) => ({ code, kinds, text: describeDtc(code) }));
}

/** O que não deu pra saber nesta leitura, em frases curtas. */
export function dtcWarnings(r) {
  const out = [];
  if (r.failed.includes('confirmed')) out.push('Não deu pra ler todos os confirmados: leia de novo.');
  if (r.failed.includes('pending')) out.push('Não deu pra ler todos os pendentes: leia de novo.');
  else if (r.pending === null) out.push('A injeção não informou pendentes.');
  if (r.failed.includes('permanent')) out.push('Não deu pra ler os permanentes.');
  return out;
}

export function dtcText(r) {
  const items = dtcItems(r);
  return [
    `Códigos de falha · ${new Date(r.t).toLocaleString('pt-BR')}`,
    `Luz da injeção: ${r.mil ? 'acesa' : 'apagada'}`,
    ...(items.length ? items.map((i) => `${i.code} (${i.kinds.join(', ')}): ${i.text}`) : ['Nenhum código']),
    ...dtcWarnings(r),
  ].join('\n');
}
