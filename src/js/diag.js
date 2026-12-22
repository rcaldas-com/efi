// Registro de diagnóstico que sobrevive à aba morrer: o que acontece quando
// o Android descarta a página (recarga, reconexão, retomada do log) não dá pra
// ver no console do celular. Últimos MAX eventos no localStorage, com hora;
// o menu mostra e copia. Mensagem igual à anterior só conta repetição (o
// laço de reconexão não enche o registro).
const KEY = 'efi.diag';
const MAX = 300;

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

let entries = load();
const listeners = new Set();

export function diag(msg) {
  const text = String(msg);
  console.log('[diag]', text);
  const last = entries[entries.length - 1];
  if (last && last.m === text) {
    last.n = (last.n || 1) + 1;
    last.u = Date.now();
  } else {
    entries.push({ t: Date.now(), m: text });
    if (entries.length > MAX) entries = entries.slice(-MAX);
  }
  try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch {}
  for (const fn of listeners) fn();
}

function hhmmss(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Texto do registro, do mais velho pro mais novo. */
export function diagText() {
  return entries.map((e) => {
    const rep = e.n > 1 ? ` (×${e.n}, até ${hhmmss(e.u).slice(6)})` : '';
    return `${hhmmss(e.t)} ${e.m}${rep}`;
  }).join('\n');
}

export function diagClear() {
  entries = [];
  localStorage.removeItem(KEY);
  for (const fn of listeners) fn();
}

export function onDiag(fn) {
  listeners.add(fn);
}

/** Promessa que desiste depois de ms (operações de hardware/arquivo que
 * às vezes nunca respondem depois que o Android recarrega a página). */
export function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: sem resposta em ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
