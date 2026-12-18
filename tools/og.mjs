// Gera src/img/og.png (1200×630), a imagem de compartilhamento (Open Graph)
// de efi.rcaldas.com: faixa com ícone e nome em cima, o dash de verdade
// embaixo — desenhado pelo próprio dashboard.js com dados de demonstração.
// Regerar quando o dash mudar de cara. Precisa do dev rodando
// (http://localhost:8420); da raiz do efi:
//
//   docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp \
//     -e PUPPETEER_CACHE_DIR=/home/pptruser/.cache/puppeteer -v "$PWD":/efi \
//     ghcr.io/puppeteer/puppeteer:latest sh -c 'cp /efi/tools/og.mjs /tmp/ &&
//     ln -s /home/pptruser/node_modules /tmp/node_modules && node /tmp/og.mjs'
//
// Com o seu usuário (--user) o og.png sai com o seu dono — rodando como o
// usuário da imagem, ele não sobrescreve o arquivo que já existe. O
// node_modules no /tmp é porque o import resolve a partir do script.
//
// Fica fora da imagem de produção (o Dockerfile só copia src/).
import puppeteer from 'puppeteer';

const BASE = process.env.EFI_URL || 'http://localhost:8420';
const OUT = process.env.OUT || '/efi/src/img/og.png';
const W = 1200, H = 630, BAND = 132;

const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.error('pageerror', e.message));
await page.goto(`${BASE}/`); // mesma origem pros imports do módulo
const favicon = await (await fetch(`${BASE}/img/favicon.svg`)).text();
await page.setContent(`<!doctype html><html><head><style>
  html, body { margin: 0; width: ${W}px; height: ${H}px; background: #12172a; overflow: hidden;
    font-family: system-ui, sans-serif; color: #fff; }
  header { height: ${BAND}px; box-sizing: border-box; padding: 0 48px; display: flex; align-items: center; gap: 26px;
    border-bottom: 2px solid #2a3a5c; }
  header svg { width: 84px; height: 84px; flex: none; }
  h1 { margin: 0; font-size: 54px; line-height: 1; letter-spacing: 1px; }
  p { margin: 8px 0 0; font-size: 25px; color: #b8c4dc; white-space: nowrap; }
  .url { margin-left: auto; font-size: 24px; color: #4fc3f7; align-self: center; white-space: nowrap; }
  canvas { display: block; width: ${W}px; height: ${H - BAND}px; }
</style></head><body>
  <header>${favicon}<div><h1>EFI</h1><p>Dash, lambda e log da Speeduino e do OBD2 no navegador</p></div>
    <span class="url">efi.rcaldas.com</span></header>
  <canvas id="d"></canvas>
  <script type="module">
    import { DashboardView } from '${BASE}/js/dashboard.js';
    const d = new DashboardView(document.getElementById('d'));
    d.setTrip({ avgKml: 10.8, km: 312.4 });
    d.setSpeeduinoConfig({ flexEnabled: false, fanMode: 1, vssEnabled: true, iacMode: 'stepper' });
    d.updateSpeeduinoData({ advanceDeg: 31, mapKpa: 64, baroKpa: 93, ethanolPct: 0, tpsPct: 23,
      lambda: 0.97, lambdaTarget: 1.07, fanOn: 0, fanDutyPct: 0, fuelLph: 9.0, idleLoad: 84,
      timestamp: 1, rpm: 2648, coolantC: 89, iatC: 29, vssKmh: 95 });
    window.done = true;
  </script></body></html>`);
await page.waitForFunction('window.done === true', { timeout: 10000 });
await new Promise((r) => setTimeout(r, 2000)); // EMA do consumo assentar
await page.screenshot({ path: OUT, type: 'png' });
await browser.close();
console.log('ok', OUT);
