// API do car app (/api/efi): login, carros, firmware e hodômetro. Mesmo
// site (.rcaldas.com): o cookie de sessão vai junto com credentials:
// 'include'. Em dev o car roda em localhost:8009.
const DEV = ['localhost', '127.0.0.1'].includes(location.hostname);
export const CAR = DEV ? 'http://localhost:8009' : 'https://car.rcaldas.com';
const API = `${CAR}/api/efi`;

export class ApiErro extends Error {
  constructor(msg, status) { super(msg); this.status = status; }
}

/** Página de login do car que volta pra `voltar` (validada lá). */
export const loginUrl = (voltar = location.href) => `${CAR}/login?callbackUrl=${encodeURIComponent(voltar)}`;

export async function api(caminho, { method = 'GET', body, keepalive = false } = {}) {
  const r = await fetch(`${API}/${caminho}`, {
    method,
    credentials: 'include',
    keepalive,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let dados = {};
  try { dados = await r.json(); } catch {}
  if (!r.ok) throw new ApiErro(dados.erro || `erro ${r.status}`, r.status);
  return dados;
}
