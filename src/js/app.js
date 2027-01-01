// Orquestração: conexão, loops de poll, troca de tela, alertas e log —
// equivalente ao MainActivity.java (só a parte de lambda/dashboard/alertas/
// log; a tela de ignição/KnockWatch não foi portada, fica só no Android).
//
// Dois loops de poll independentes, cada um dono da própria porta serial,
// mesma divisão do Android: o do ELM327 respeita a tela ativa (cada PID a
// mais nessa porta derruba a taxa de todos); o da Speeduino roda sempre que
// conectada, não importa a tela, porque não disputa banda com o ELM327.
//
// UI: barra inferior mínima (mesmo papel da barra do APK) com só o
// essencial pra dirigir — configurações, voltagem, pause/resume do log,
// alternar tela; conexões/alertas/log ficam atrás do botão ☰.
import { Elm327Manager, OBD_PIDS } from './elm327.js';
import { SpeeduinoManager, EXPECTED_SIGNATURE } from './speeduino.js';
import { LambdaChartView } from './lambdaChart.js';
import { DashboardView } from './dashboard.js';
import { AlertManager } from './alerts.js';
import { MslLogger, listDeviceLogs, downloadDeviceLog, deleteDeviceLog, deviceLogSize } from './mslLogger.js';
import { FuelTrip, calibratedFactor, CC_MIN_PER_LB_H } from './fuelTrip.js';
import { Odometer } from './odometer.js';
import { ObdPoller, SINAL_SONDA } from './obdPoller.js';
import { SpeedSource, GpsSpeed } from './speedSource.js';
import { api, loginUrl } from './carApi.js';
import { serialAvailable, bluetoothAvailable } from './usbSerial.js';
import { DeviceLink } from './deviceLink.js';
import { BackgroundKeeper } from './background.js';
import { VERSION } from './version.js';
import { diag, diagText, diagClear, onDiag, withTimeout } from './diag.js';
import { dtcItems, dtcText, dtcWarnings } from './dtc.js';

const POLL_INTERVAL_MS = 50; // igual ao Android — os PIDs/timeouts do ELM327 já controlam o ritmo real
// Entre voltas do OBD2: só um respiro pro navegador. Cada pedido já leva
// 50–250 ms; 50 ms de pausa a cada volta de 3 pedidos era ~7% do link.
const OBD_POLL_GAP_MS = 5;

const els = {
  diagBox: document.getElementById('diag-box'),
  diagText: document.getElementById('diag-text'),
  btnDiagCopy: document.getElementById('btn-diag-copy'),
  btnDiagClear: document.getElementById('btn-diag-clear'),
  dtcHint: document.getElementById('dtc-hint'),
  dtcStatus: document.getElementById('dtc-status'),
  dtcList: document.getElementById('dtc-list'),
  dtcActions: document.getElementById('dtc-actions'),
  dtcOld: document.getElementById('dtc-old'),
  dtcOldText: document.getElementById('dtc-old-text'),
  btnDtcRead: document.getElementById('btn-dtc-read'),
  btnDtcCopy: document.getElementById('btn-dtc-copy'),
  btnDtcClear: document.getElementById('btn-dtc-clear'),
  btnSettings: document.getElementById('btn-settings'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  settingsPanel: document.getElementById('settings-panel'),
  barVoltage: document.getElementById('bar-voltage'),
  btnPauseLog: document.getElementById('btn-pause-log'),
  btnBarRec: document.getElementById('btn-bar-rec'),
  barRecTime: document.getElementById('bar-rec-time'),
  chipLink: document.getElementById('chip-link'),
  barFan: document.getElementById('bar-fan'),
  obdInfo: document.getElementById('obd-info'),
  obdSinais: document.getElementById('obd-sinais'),
  obdSinaisLista: document.getElementById('obd-sinais-lista'),
  obdSinaisHint: document.getElementById('obd-sinais-hint'),
  btnToggleScreen: document.getElementById('btn-toggle-screen'),

  btnConnect: document.getElementById('btn-connect'),
  btnConnectBt: document.getElementById('btn-connect-bt'),
  btHint: document.getElementById('bt-hint'),
  btnDisconnect: document.getElementById('btn-disconnect'),
  status: document.getElementById('status'),
  btnConnectSpeeduino: document.getElementById('btn-connect-speeduino'),
  btnConnectSpeeduinoBt: document.getElementById('btn-connect-speeduino-bt'),
  btnDisconnectSpeeduino: document.getElementById('btn-disconnect-speeduino'),
  statusSpeeduino: document.getElementById('status-speeduino'),

  chartCanvas: document.getElementById('chart'),
  dashboardCanvas: document.getElementById('dashboard'),
  alertBanner: document.getElementById('alert-banner'),

  cfgVoltageMin: document.getElementById('cfg-voltage-min'),
  cfgVoltageHyst: document.getElementById('cfg-voltage-hyst'),
  cfgTempMax: document.getElementById('cfg-temp-max'),
  cfgTempHyst: document.getElementById('cfg-temp-hyst'),
  cfgGps: document.getElementById('cfg-gps'),
  gpsState: document.getElementById('gps-state'),
  cfgInjFlow: document.getElementById('cfg-inj-flow'),
  injFlowHint: document.getElementById('inj-flow-hint'),
  cfgDistFactor: document.getElementById('cfg-dist-factor'),
  cfgTripKm: document.getElementById('cfg-trip-km'),
  tripSummary: document.getElementById('trip-summary'),
  btnTripReset: document.getElementById('btn-trip-reset'),
  cfgTripLiters: document.getElementById('cfg-trip-liters'),
  btnTripCalibrate: document.getElementById('btn-trip-calibrate'),
  tripCalibrateStatus: document.getElementById('trip-calibrate-status'),
  btnSaveAlerts: document.getElementById('btn-save-alerts'),

  btnLogStart: document.getElementById('btn-log-start'),
  btnLogStop: document.getElementById('btn-log-stop'),
  btnLogPause: document.getElementById('btn-log-pause'),
  logRecording: document.getElementById('log-recording'),
  logTime: document.getElementById('log-time'),
  logStatus: document.getElementById('log-status'),
  deviceLogs: document.getElementById('device-logs'),
  firmwareSection: document.getElementById('firmware-section'),
  cfgBackground: document.getElementById('cfg-background'),
  bgState: document.getElementById('bg-state'),
  toast: document.getElementById('toast'),
};

const elm327 = new Elm327Manager();
const speeduino = new SpeeduinoManager();
// Vazão do bico pro consumo instantâneo — a Speeduino não guarda (no
// TunerStudio fica no vehicle.properties do projeto), então fica aqui.
// Em lb/h (como vem na especificação do bico); o cálculo usa cc/min.
// A calibração no posto ajusta a própria vazão (não precisa bater com a
// nominal do bico).
const INJ_FLOW_KEY = 'efi.injFlowLbH';
const DIST_FACTOR_KEY = 'efi.distFactor';
let injFlowLbH = parseFloat(localStorage.getItem(INJ_FLOW_KEY)) || null;
// Versão anterior guardava uma "correção do consumo" à parte: vira vazão.
const oldFuelFactor = parseFloat(localStorage.getItem('efi.fuelFactor'));
if (injFlowLbH && oldFuelFactor > 0 && oldFuelFactor !== 1) {
  injFlowLbH *= oldFuelFactor;
  localStorage.setItem(INJ_FLOW_KEY, String(injFlowLbH));
}
localStorage.removeItem('efi.fuelFactor');
speeduino.injFlowCcMin = injFlowLbH ? injFlowLbH * CC_MIN_PER_LB_H : null;
// Distância do consumo = VSS × correção (hodômetro do carro ÷ VSS).
let distFactor = parseFloat(localStorage.getItem(DIST_FACTOR_KEY)) || 1;
// Consumo médio desde o último abastecimento.
const fuelTrip = new FuelTrip();
// Km rodados pro hodômetro do car app (contador próprio, ver odometer.js).
const odometer = new Odometer();
const chart = new LambdaChartView(els.chartCanvas);
const dashboard = new DashboardView(els.dashboardCanvas);
const alertManager = new AlertManager();
const mslLogger = new MslLogger();
const obdPoller = new ObdPoller(elm327);

document.getElementById('app-version').textContent = VERSION === 'dev' ? 'dev' : `v ${VERSION}`;

// Volta na tela em que estava (o Android recarrega a aba em segundo plano).
let screen = localStorage.getItem('efi.screen') === 'dashboard' ? 'dashboard' : 'lambda';
let polling = false;
let pollTimer = null;

let speeduinoPolling = false;
let speeduinoPollTimer = null;
let lastSpeeduinoData = null;
let lastObdData = null;

// Ícones (mesmo traço dos do HTML) pros botões que trocam de estado.
const ICONS = {
  rec: '<svg viewBox="0 0 24 24" class="ic"><circle cx="12" cy="12" r="7" class="fill"/></svg>',
  stop: '<svg viewBox="0 0 24 24" class="ic"><rect x="6" y="6" width="12" height="12" rx="2" class="fill"/></svg>',
  pause: '<svg viewBox="0 0 24 24" class="ic"><rect x="6" y="5" width="4" height="14" rx="1" class="fill"/><rect x="14" y="5" width="4" height="14" rx="1" class="fill"/></svg>',
  play: '<svg viewBox="0 0 24 24" class="ic"><path d="M8 5l11 7-11 7z" class="fill"/></svg>',
  gauge: '<svg viewBox="0 0 24 24" class="ic"><path d="M4.5 17a8.5 8.5 0 1 1 15 0"/><path d="M12 13l4-5"/><circle cx="12" cy="13" r="1.4" class="fill"/></svg>',
  download: '<svg viewBox="0 0 24 24" class="ic"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>',
  trash: '<svg viewBox="0 0 24 24" class="ic"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>',
};

// state: 'on' | 'busy' | 'off' | 'error' (bolinha colorida no menu); sem
// state, mantém o que updateConnectButtons() decidiu.
function setStatus(text, state) {
  els.status.textContent = text;
  if (state) els.status.dataset.state = state;
}

function setSpeeduinoStatus(text, state) {
  els.statusSpeeduino.textContent = text;
  if (state) els.statusSpeeduino.dataset.state = state;
}

function setBatteryVoltage(v) {
  els.barVoltage.textContent = `${v.toFixed(1)}V`;
}

function renderAlerts(alerts) {
  els.alertBanner.innerHTML = '';
  els.alertBanner.hidden = alerts.length === 0;
  for (const msg of alerts) {
    const div = document.createElement('div');
    div.className = 'alert-item';
    div.textContent = msg;
    els.alertBanner.appendChild(div);
  }
}

// ---- ELM327 ----

// Botões seguem a intenção (lembrado ou conectado), não só a porta: durante
// uma reconexão o Desconectar continua lá pra desistir dela.
function updateConnectButtons() {
  const bt = bluetoothAvailable();
  const elmOn = elmLink.up || elmLink.wanted;
  els.btnConnect.parentElement.hidden = elmOn;
  els.btnConnect.disabled = false;
  els.btnConnectBt.hidden = !bt;
  els.btnConnectBt.disabled = false;
  els.btnDisconnect.hidden = !elmOn;
  const sdOn = speeduinoLink.up || speeduinoLink.wanted;
  els.btnConnectSpeeduino.parentElement.hidden = sdOn;
  els.btnConnectSpeeduino.disabled = false;
  els.btnConnectSpeeduinoBt.hidden = !bt;
  els.btnConnectSpeeduinoBt.disabled = false;
  els.btnDisconnectSpeeduino.hidden = !sdOn;
  els.btHint.hidden = !bt || (elmOn && sdOn);

  // Bolinhas: verde conectado, amarela reconectando, cinza desligado. No
  // menu uma por aparelho; na barra uma só pras conexões em uso (amarela se
  // alguma está reconectando, verde se todas vivas, cinza sem nenhuma).
  const linkState = (link) => (link.up ? 'on' : link.wanted ? 'busy' : 'off');
  els.statusSpeeduino.dataset.state = linkState(speeduinoLink);
  els.status.dataset.state = linkState(elmLink);
  const inUse = [speeduinoLink, elmLink].map(linkState).filter((st) => st !== 'off');
  els.chipLink.dataset.state = inUse.includes('busy') ? 'busy' : inUse.length ? 'on' : 'off';
}

const elmLink = new DeviceLink({
  storageKey: 'efi.device.elm327',
  manager: elm327,
  setup: (port, bluetooth) => elm327.connect(port, bluetooth),
  // A busca de protocolo com a ignição desligada leva até ~13 s (elm327.js),
  // fora abrir o Bluetooth: com os 15 s padrão a reconexão entrava em laço.
  setupTimeoutMs: 30000,
  onStatus: setStatus,
  onUp: () => {
    diag(`elm327: conectado${elm327.session.bluetooth ? ' (Bluetooth)' : ''}, protocolo ${elm327.protocol ?? '?'}`);
    setStatus(elm327.session.bluetooth ? 'Conectado (Bluetooth)' : 'Conectado');
    aplicarSinais();
    renderObdInfo();
    medirDepois();
    redetectarEm = Date.now() + REDETECTAR_MS;
    renderDtc();
    updateConnectButtons();
    startPolling();
    updateWakeLock();
  },
  onDown: () => {
    stopPolling();
    mslLogger.setObdKeys(null);
    renderObdInfo();
    renderObdSinais();
    renderDtc();
    updateConnectButtons();
    updateWakeLock();
  },
});

async function connect(bluetooth = false) {
  els.btnConnect.disabled = true;
  els.btnConnectBt.disabled = true;
  setStatus('Conectando…');
  try {
    await elmLink.connectNew(bluetooth);
  } catch (e) {
    console.error(e);
    setStatus('Falha ao conectar: ' + connectError(e, bluetooth), 'error');
    els.btnConnect.disabled = false;
    els.btnConnectBt.disabled = false;
  }
}

// Seletor cancelado ou vazio dá NotFoundError; no Bluetooth quase sempre é
// aparelho não pareado (o seletor só mostra os pareados com porta serial).
function connectError(e, bluetooth) {
  if (bluetooth && e?.name === 'NotFoundError') {
    return 'nenhum aparelho escolhido — pareie o módulo Bluetooth nas configurações do sistema e tente de novo';
  }
  return e?.message || String(e);
}

async function disconnect() {
  await elmLink.disconnect();
  chart.clearData();
  dashboard.clearData();
  setStatus('Desconectado');
  updateConnectButtons();
  updateWakeLock();
}

/** O ELM327 atende um pedido por vez: o poll e a leitura de falhas entram
 * em fila, um espera o outro terminar. */
let elmFila = Promise.resolve();
function comElm(fn) {
  const r = elmFila.then(fn);
  elmFila = r.catch(() => {});
  return r;
}

// Cada conexão tem o seu laço: um que ficou esperando a fila enquanto a
// conexão caiu e voltou não pode seguir junto com o novo.
let pollGen = 0;

function startPolling() {
  if (polling) return;
  polling = true;
  pollLoop(++pollGen);
}

function stopPolling() {
  polling = false;
  if (pollTimer) clearTimeout(pollTimer);
}

async function pollLoop(gen) {
  const vale = () => polling && gen === pollGen && elm327.isConnected();
  if (!vale()) return;
  if (!elm327.session.isReading()) { elmLink.check(); return; }
  // Exceção solta aqui matava o loop em silêncio (tela parada, porta "aberta").
  try {
    await comElm(() => (vale() ? pollOnce() : null));
  } catch (e) {
    console.warn('[ELM327] poll:', e);
  }
  if (polling && gen === pollGen) {
    pollTimer = setTimeout(pollLoop, OBD_POLL_GAP_MS, gen);
  }
}

// Carro que não informou os PIDs ao conectar (ignição desligada, busca de
// protocolo que não terminou): sem a lista, o app tenta todos os PIDs e a
// sonda errada (wideband do Omega). Tenta detectar de novo a cada 15 s; achou
// → refaz a lista de sinais. Carro que nunca informa custa 1–2 pedidos a cada
// 15 s.
const REDETECTAR_MS = 15000;
let redetectarEm = 0;

async function pollOnce() {
  if (elm327.supported == null && Date.now() >= redetectarEm) {
    redetectarEm = Date.now() + REDETECTAR_MS;
    await elm327.detect();
    if (elm327.supported) {
      diag(`elm327: PIDs detectados depois de conectar, protocolo ${elm327.protocol ?? '?'}`);
      aplicarSinais();
      renderObdInfo();
    }
  }
  // Um modo só, qualquer tela, gravando ou não: sondas em toda volta e os
  // outros PIDs revezando (obdPoller.js). Painel, gráfico e log leem o mesmo.
  await obdPoller.cycle();
  const d = obdPoller.snapshot();
  mslLogger.updateObd(d);
  lastObdData = d;

  if (screen === 'lambda') {
    const narrow = d.o2Kind === 'narrow';
    chart.setMode(narrow ? 'volts' : 'lambda');
    if (narrow) chart.addData(d.o2V ?? null, d.o2V2 ?? null);
    else chart.addData(d.lambda ?? null, d.lambda2 ?? null);
  }
  dashboard.updateData(d);

  const sd = lastSpeeduinoData;
  const v = d.batteryV ?? sd?.batteryV ?? null;
  if (v != null) setBatteryVoltage(v);
  renderAlerts(alertManager.evaluate(v, d.coolantC ?? sd?.coolantC ?? null));

  // Hodômetro pela velocidade do OBD2 só sem a da Speeduino (não soma duas
  // vezes o mesmo trecho).
  if (!speeduinoGivesSpeed()) {
    odometer.add(d.vssKmh != null ? d.vssKmh * distFactor : null, d.timestamp);
  }
}

/** A Speeduino está lendo e o VSS dela vale? Aí a velocidade é a dela. */
function speeduinoGivesSpeed() {
  const sd = lastSpeeduinoData;
  return !!(sd && speeduino.isConnected() && sd.vssConfigured !== false && sd.speedSource === 'vss' && Date.now() - sd.timestamp < 2000);
}

/** Protocolo, sonda e PIDs do carro, no menu (diagnóstico pra carro novo). */
function renderObdInfo() {
  // elmLink.up, não isConnected(): ao desconectar, o aviso vem antes de fechar a porta.
  if (!elmLink.up) { els.obdInfo.textContent = ''; return; }
  const kind = { current: 'wideband (corrente)', ratio: 'wideband (tensão)', narrow: 'comum (0–1 V)' }[elm327.o2?.[0]?.kind] ?? 'nenhuma';
  const pids = elm327.supportedList();
  const ms = elm327.msPerRequest != null ? ` · ~${Math.round(elm327.msPerRequest)} ms por pedido` : '';
  els.obdInfo.textContent = `Protocolo ${elm327.protocol ?? '?'} · sonda ${kind}${ms}` +
    `${elm327.oneResponse ? '' : ' · sem resposta única'} · ` +
    (pids ? `PIDs: ${pids}` : 'o carro não informou os PIDs');
}

// ---- Sinais do OBD2 (o que ler) ----
// Cada sinal a mais divide o link: na USB (~50 ms por pedido) dá pra ler
// tudo; no Bluetooth com protocolo lento (C3: ~250 ms) 12 sinais deixavam a
// rotação a cada ~1,5 s. Escolha salva por tipo de conexão; no Bluetooth o
// padrão são os sinais da 1ª versão do painel (rotação, velocidade, água,
// ar, sonda, bateria) e há um teto. Não contam no teto a bateria (ATRV, do
// próprio adaptador, rápida) e os lentos (relidos a cada 2 s ou mais: água,
// ar, trim longo, baro, etanol — juntos ~15% do link a 200 ms por pedido).
// O teto é dos rápidos (rotação, MAP, TPS, velocidade, sonda…), que dividem
// o link entre si.
const OBD_BT_MAX = 6;
const OBD_BT_PADRAO = ['rpm', 'vssKmh', 'coolantC', 'iatC', SINAL_SONDA, 'batteryV'];
const LENTOS = new Set(['batteryV', ...OBD_PIDS.filter((d) => d.ms >= 2000).map((d) => d.key)]);

const obdTransporte = () => (elm327.session.bluetooth ? 'bt' : 'usb');

function sinaisEscolhidos() {
  const t = obdTransporte();
  const disp = obdPoller.available().map((x) => x.key);
  let sel;
  try { sel = JSON.parse(localStorage.getItem(`efi.obd.sinais.${t}`) || 'null'); } catch { sel = null; }
  if (!Array.isArray(sel)) sel = t === 'bt' ? OBD_BT_PADRAO : disp;
  sel = disp.filter((k) => sel.includes(k));
  if (t === 'bt') {
    let n = 0;
    sel = sel.filter((k) => LENTOS.has(k) || ++n <= OBD_BT_MAX);
  }
  return new Set(sel);
}

function aplicarSinais() {
  obdPoller.reset(sinaisEscolhidos());
  // Gravando, as colunas do arquivo já foram decididas; vale pro próximo log.
  mslLogger.setObdKeys(obdPoller.keys());
  renderObdSinais();
}

function renderObdSinais() {
  if (!elmLink.up) { els.obdSinais.hidden = true; return; }
  const bt = obdTransporte() === 'bt';
  const sel = sinaisEscolhidos();
  const contam = [...sel].filter((k) => !LENTOS.has(k)).length;
  els.obdSinais.hidden = false;
  els.obdSinaisHint.textContent = bt
    ? `Bluetooth: até ${OBD_BT_MAX} sinais rápidos (${contam} escolhidos; água, ar, bateria e outros lentos não contam). Menos sinais, leitura mais rápida.`
    : 'USB: pode ler todos. Menos sinais, leitura mais rápida.';
  els.obdSinaisLista.innerHTML = obdPoller.available().map(({ key, nome }) => {
    const on = sel.has(key);
    const travado = bt && !on && !LENTOS.has(key) && contam >= OBD_BT_MAX;
    return `<label class="field check">${nome}<input type="checkbox" data-sinal="${key}" ${on ? 'checked' : ''} ${travado ? 'disabled' : ''}></label>`;
  }).join('');
}

els.obdSinaisLista.addEventListener('change', (ev) => {
  const k = ev.target.dataset?.sinal;
  if (!k) return;
  const sel = sinaisEscolhidos();
  if (ev.target.checked) sel.add(k); else sel.delete(k);
  localStorage.setItem(`efi.obd.sinais.${obdTransporte()}`, JSON.stringify([...sel]));
  diag(`obd: sinais (${obdTransporte()}) = ${[...sel].join(', ')}`);
  aplicarSinais();
});

/** Registra no diagnóstico a velocidade real do link, já estabilizada. */
let medirTimer = null;
function medirDepois() {
  clearTimeout(medirTimer);
  medirTimer = setTimeout(() => {
    if (!elm327.isConnected() || elm327.msPerRequest == null) return;
    diag(`elm327: ~${Math.round(elm327.msPerRequest)} ms por pedido, ${obdPoller.items.length + obdPoller.everyCycle.filter(Boolean).length} sinais, resposta única ${elm327.oneResponse ? 'sim' : 'não'}`);
    if (!els.settingsPanel.hidden) renderObdInfo();
  }, 20000);
}

// ---- Códigos de falha (OBD2) ----
// Só injeção original, pelo ELM327. O painel para enquanto lê (uns segundos).
// Zerar relê e guarda a lista antes de apagar (DTC_OLD_KEY, últimas 10).
const DTC_OLD_KEY = 'efi.dtc.zerados';
let dtc = null; // última leitura
let dtcBusy = false;
let dtcMsg = '';

function dtcOld() {
  try {
    const v = JSON.parse(localStorage.getItem(DTC_OLD_KEY));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

function renderDtc() {
  const on = elmLink.up;
  const items = dtc ? dtcItems(dtc) : [];
  els.dtcHint.textContent = on
    ? 'Ignição ligada. O painel para por alguns segundos durante a leitura.'
    : 'Conecte o OBD2 (ELM327). Vale para carro com a injeção original.';
  els.btnDtcRead.disabled = !on || dtcBusy;
  els.dtcStatus.textContent = dtcMsg;
  els.dtcList.hidden = !items.length;
  els.dtcList.innerHTML = items.map((i) =>
    `<li><strong>${i.code}</strong><span class="dtc-kind">${i.kinds.join(', ')}</span><span class="dtc-desc">${i.text}</span></li>`).join('');
  els.dtcActions.hidden = !dtc;
  // Só permanentes: o modo 04 não apaga.
  els.btnDtcClear.hidden = !dtc || !(dtc.mil || dtc.confirmed.length || dtc.pending?.length);
  els.btnDtcClear.disabled = !on || dtcBusy;
  const old = dtcOld();
  els.dtcOld.hidden = !old.length;
  els.dtcOldText.textContent = [...old].reverse()
    .map((r) => (r.cleared ? '' : 'Tentou zerar, sem confirmação da injeção\n') + dtcText(r)).join('\n\n');
}

function dtcResumo(r) {
  const n = dtcItems(r).length;
  return [
    `${new Date(r.t).toLocaleTimeString('pt-BR')}: ${n === 0 ? 'nenhum código' : n === 1 ? '1 código' : `${n} códigos`}, luz da injeção ${r.mil ? 'acesa' : 'apagada'}.`,
    ...dtcWarnings(r),
  ].join(' ');
}

const dtcDiag = (r) => dtcItems(r).map((i) => `${i.code} (${i.kinds.join(', ')})`).join('; ') || 'nenhum';

/** Trava os botões, roda na fila do ELM327 e mostra o erro, se houver. */
async function dtcRun(msg, fn) {
  if (dtcBusy) return;
  dtcBusy = true;
  dtcMsg = msg;
  renderDtc();
  try {
    await comElm(fn);
  } catch (e) {
    dtcMsg = `⚠ ${e.message || e}`;
    diag(`falhas: ${e.message || e}`);
  } finally {
    dtcBusy = false;
    renderDtc();
  }
}

els.btnDtcRead.addEventListener('click', () => dtcRun('Lendo…', async () => {
  dtc = await elm327.readDtcs();
  dtcMsg = dtcResumo(dtc);
  diag(`falhas: ${dtcDiag(dtc)}`);
}));

els.btnDtcClear.addEventListener('click', () => {
  if (!confirm('Zerar os códigos de falha?\n\n' +
    'Desligue o motor e deixe a ignição ligada.\n\n' +
    'Zerar não conserta: se o defeito continuar, o código volta. Apaga também os dados gravados na hora da falha ' +
    'e pode apagar os ajustes que a injeção aprendeu (a lenta pode ficar estranha por alguns km).\n\n' +
    'A lista fica guardada aqui em "Códigos já zerados".')) return;
  dtcRun('Zerando… não desligue a ignição.', async () => {
    const { before, after } = await elm327.clearDtcs((r) => {
      localStorage.setItem(DTC_OLD_KEY, JSON.stringify([...dtcOld(), r].slice(-10)));
      diag(`falhas: vai zerar ${dtcDiag(r)}`);
    });
    const old = dtcOld();
    old[old.length - 1].cleared = true;
    localStorage.setItem(DTC_OLD_KEY, JSON.stringify(old));
    diag(`falhas: zerou; depois: ${after ? dtcDiag(after) : 'não deu pra reler'}`);
    dtc = after;
    if (!after) dtcMsg = 'Zerado, mas não deu pra ler de novo. Toque em Ler códigos pra conferir.';
    else {
      const era = new Set(dtcItems(before).map((i) => i.code));
      const voltou = dtcItems(after).filter((i) => era.has(i.code)).map((i) => i.code);
      dtcMsg = `Zerado. ${voltou.length ? `Continua: ${voltou.join(', ')}. ` : ''}${dtcResumo(after)}`;
    }
  });
});

els.btnDtcCopy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(dtcText(dtc));
    toast('Códigos copiados');
  } catch {
    toast('Não deu pra copiar');
  }
});

// ---- Speeduino ----

// ~8 leituras falhas seguidas (500ms de timeout cada) ≈ 4s sem resposta =
// conexão morta. Motor desligado não conta: a placa vive da USB e responde.
// ---- Velocidade: VSS, OBD2 ou GPS (regras em speedSource.js) ----
const GPS_KEY = 'efi.gps';
const speedSource = new SpeedSource();
const gps = new GpsSpeed();
let gpsPermitido = localStorage.getItem(GPS_KEY) !== '0';
let fonteAnterior = null;

/** Troca data.vssKmh pela velocidade que vale e diz a fonte
 * (data.speedSource): painel, log e consumo leem daqui. */
function aplicarVelocidade(data) {
  const t = data.timestamp;
  const obdKmh = elm327.isConnected() && lastObdData && Date.now() - lastObdData.timestamp < 2000
    ? lastObdData.vssKmh ?? null : null;
  speedSource.update({ vssKmh: data.vssKmh, configured: data.vssConfigured, rpm: data.rpm, outraKmh: gps.kmh() ?? obdKmh, t });
  if (gpsPermitido && speedSource.querGps && obdKmh == null) gps.start();
  else gps.stop();
  const usavel = gpsPermitido && gps.disponivel ? { kmh: gps.kmh(), teveLeitura: gps.teveLeitura } : null;
  const { kmh, fonte } = speedSource.escolher(data.vssKmh, obdKmh, usavel);
  data.vssKmh = kmh;
  data.speedSource = fonte;
  if (fonte !== fonteAnterior) {
    if (fonteAnterior || fonte !== 'vss') {
      diag(`velocidade: ${fonte}${speedSource.desligado ? ' (VSS desligado na tune)' : speedSource.morto ? ' (VSS sem sinal)' : ''}`);
    }
    if (fonte === 'gps') toast('A injeção não tem sinal de velocidade: usando o GPS do celular', 5000);
    fonteAnterior = fonte;
    renderGps();
  }
  return data;
}

function renderGps() {
  els.cfgGps.checked = gpsPermitido;
  els.gpsState.textContent = !gps.geo ? 'Este navegador não dá acesso ao GPS.'
    : gps.negado ? 'Localização bloqueada: libere nas permissões do site e reabra o app.'
      : gps.ligado ? (gps.teveLeitura ? 'GPS ligado.' : 'GPS ligado, esperando a primeira leitura.')
        : 'GPS desligado agora.';
}
gps.onEstado = () => {
  diag(`gps: ${gps.negado ? 'permissão negada' : gps.ligado ? (gps.teveLeitura ? 'lendo' : 'ligado') : 'desligado'}`);
  renderGps();
};
els.cfgGps.addEventListener('change', () => {
  gpsPermitido = els.cfgGps.checked;
  localStorage.setItem(GPS_KEY, gpsPermitido ? '1' : '0');
  gps.negado = false; // ligar de novo tenta outra vez a permissão
  if (!gpsPermitido) gps.stop();
  renderGps();
});
renderGps();

const SPEEDUINO_MAX_FAILURES = 8;

const speeduinoLink = new DeviceLink({
  storageKey: 'efi.device.speeduino',
  manager: speeduino,
  maxFailures: SPEEDUINO_MAX_FAILURES,
  setup: async (port, bluetooth) => {
    await speeduino.connect(port, bluetooth);
    // O motivo aparece no status e no diagnóstico: "não respondeu" (porta
    // errada; no Bluetooth, módulo fora da Serial0 ou UART ≠ 115200) é
    // diferente de "respondeu outra versão" (offsets do bloco mudam).
    const sig = await speeduino.readSignature();
    if (!sig) {
      throw new Error(bluetooth || speeduino.session.bluetooth
        ? 'a ECU não respondeu pelo Bluetooth (módulo na Serial0 a 115200? TunerStudio/outro app conectado?)'
        : 'não respondeu como Speeduino — porta errada ou TunerStudio aberto?');
    }
    if (!sig.startsWith(EXPECTED_SIGNATURE)) {
      throw new Error(`a ECU respondeu "${sig}": este app lê só ${EXPECTED_SIGNATURE}`);
    }
    await speeduino.readStoich();
    await speeduino.readConfig();
    const iac = speeduino.iacAlgorithm;
    dashboard.setSpeeduinoConfig({
      flexEnabled: speeduino.flexEnabled,
      fanMode: speeduino.fanMode,
      vssEnabled: speeduino.vssMode != null ? speeduino.vssMode !== 0 : null,
      iacMode: iac == null || iac < 2 ? null : (speeduino.iacIsStepper() ? 'stepper' : 'pwm'),
    });
  },
  onStatus: setSpeeduinoStatus,
  onUp: () => {
    diag(`speeduino: conectada${speeduino.session.bluetooth ? ' (Bluetooth)' : ''}`);
    setSpeeduinoStatus(speeduino.session.bluetooth ? 'Speeduino conectada (Bluetooth)' : 'Speeduino conectada');
    updateConnectButtons();
    startSpeeduinoPolling();
    updateWakeLock();
  },
  onDown: () => {
    stopSpeeduinoPolling();
    updateFanLight(null);
    dashboard.setSpeeduinoStale(true);
    updateConnectButtons();
    updateWakeLock();
  },
});

async function connectSpeeduino(bluetooth = false) {
  els.btnConnectSpeeduino.disabled = true;
  els.btnConnectSpeeduinoBt.disabled = true;
  setSpeeduinoStatus('Conectando…');
  try {
    await speeduinoLink.connectNew(bluetooth);
  } catch (e) {
    console.error(e);
    setSpeeduinoStatus('Falha ao conectar: ' + connectError(e, bluetooth), 'error');
    els.btnConnectSpeeduino.disabled = false;
    els.btnConnectSpeeduinoBt.disabled = false;
  }
}

async function disconnectSpeeduino() {
  await speeduinoLink.disconnect();
  lastSpeeduinoData = null;
  gps.stop();
  fonteAnterior = null;
  updateFanLight(null);
  dashboard.clearSpeeduinoData();
  setSpeeduinoStatus('Speeduino desconectada');
  updateConnectButtons();
  updateWakeLock();
}

function startSpeeduinoPolling() {
  if (speeduinoPolling) return;
  speeduinoPolling = true;
  speeduinoPollLoop();
}

function stopSpeeduinoPolling() {
  speeduinoPolling = false;
  if (speeduinoPollTimer) clearTimeout(speeduinoPollTimer);
}

/** Luz da ventoinha na barra: só com a Speeduino lendo e o controle de
 * ventoinha ligado na tune (fanMode 1 liga/desliga, 2 PWM; 0 = sem
 * controle). O OBD2 padrão não tem ventoinha. */
function updateFanLight(data) {
  const show = !!data && speeduino.fanMode != null && speeduino.fanMode !== 0;
  els.barFan.hidden = !show;
  if (!show) return;
  const on = data.fanOn === 1;
  els.barFan.classList.toggle('on', on);
  const duty = speeduino.fanMode === 2 && on && data.fanDutyPct != null ? ` ${data.fanDutyPct.toFixed(0)}%` : '';
  els.barFan.title = on ? `Ventoinha ligada${duty}` : 'Ventoinha desligada';
}

/** Independente do pollLoop do ELM327 — porta USB própria, sem disputa.
 * Roda sempre (não só na tela de dashboard), pra alimentar o MslLogger
 * continuamente mesmo com o gráfico de lambda em primeiro plano. */
async function speeduinoPollLoop() {
  if (!speeduinoPolling || !speeduino.isConnected()) return;
  if (!speeduino.session.isReading()) { speeduinoLink.check(); return; }

  try {
    const data = await speeduino.readOutputChannels();
    // Leitura falha volta só com timestamp: não pode sobrescrever o último
    // dado bom (o log gravava linhas só com Time, o painel piscava vazio).
    const ok = data.rpm != null;
    speeduinoLink.reportRead(ok);
    if (ok) {
      updateFanLight(data);
      aplicarVelocidade(data);
      mslLogger.updateSpeeduino(data);
      // A correção da distância é do sensor do carro; o GPS já é a real.
      const fator = data.speedSource === 'gps' ? 1 : distFactor;
      // GPS sem leitura agora (túnel): não soma litro sem km.
      fuelTrip.add(data.speedSource === 'gps' && data.vssKmh == null ? null : data.fuelLph, data.vssKmh != null ? data.vssKmh * fator : null, data.timestamp);
      // O hodômetro soma só o VSS aqui: a do OBD2 entra no pollOnce e a do GPS
      // não vai pro km do carro.
      if (data.vssConfigured !== false && data.speedSource === 'vss') {
        odometer.add(data.vssKmh != null ? data.vssKmh * distFactor : null, data.timestamp);
      }
      dashboard.setTrip(fuelTrip);
      lastSpeeduinoData = data;
      dashboard.updateSpeeduinoData(data);
      // Sem OBD2 o pollLoop do ELM327 nem roda: gráfico de lambda, tensão na
      // barra e alertas saem da Speeduino.
      if (!elm327.isConnected()) {
        if (screen === 'lambda') { chart.setMode('lambda'); chart.addData(data.lambda ?? null, null); }
        if (data.batteryV != null) setBatteryVoltage(data.batteryV);
        renderAlerts(alertManager.evaluate(data.batteryV ?? null, data.coolantC ?? null));
      }
    }
  } catch (e) {
    console.warn('[SPEEDUINO] poll:', e);
  }

  if (speeduinoPolling) {
    speeduinoPollTimer = setTimeout(speeduinoPollLoop, POLL_INTERVAL_MS);
  }
}

// ---- Tela ----
// O botão anuncia a PRÓXIMA tela do ciclo (mesma ideia do APK): "⚙" em cima
// da tela de lambda (próxima = dashboard), "λ" em cima do dashboard
// (próxima = lambda).

function applyScreen() {
  els.chartCanvas.hidden = screen !== 'lambda';
  els.dashboardCanvas.hidden = screen !== 'dashboard';
  // Mostra a PRÓXIMA tela: painel (mostrador) em cima do gráfico, λ em cima do painel.
  if (screen === 'lambda') els.btnToggleScreen.innerHTML = ICONS.gauge;
  else els.btnToggleScreen.textContent = 'λ';
}

function toggleScreen() {
  screen = screen === 'lambda' ? 'dashboard' : 'lambda';
  localStorage.setItem('efi.screen', screen);
  applyScreen();
}

els.btnToggleScreen.addEventListener('click', () => {
  toggleScreen();
  screenToggled = true;
  syncBack();
});
applyScreen();

// ---- Configurações (painel atrás do ☰) ----

function openSettings() {
  els.cfgVoltageMin.value = alertManager.voltageMin;
  els.cfgVoltageHyst.value = alertManager.voltageHysteresis;
  els.cfgTempMax.value = alertManager.tempMax;
  els.cfgTempHyst.value = alertManager.tempHysteresis;
  renderFuelSettings();
  renderBackgroundState();
  renderOdometer();
  loadOdometerCars();
  renderObdInfo();
  renderObdSinais();
  renderDtc();
  els.settingsPanel.hidden = false;
  syncBack();
}

function closeSettings() {
  els.settingsPanel.hidden = true;
}

function saveAlertSettings() {
  const voltageMin = parseFloat(els.cfgVoltageMin.value);
  const voltageHyst = parseFloat(els.cfgVoltageHyst.value);
  const tempMax = parseFloat(els.cfgTempMax.value);
  const tempHyst = parseFloat(els.cfgTempHyst.value);
  if ([voltageMin, voltageHyst, tempMax, tempHyst].some(Number.isNaN)) return;
  alertManager.saveSettings(voltageMin, voltageHyst, tempMax, tempHyst);
}

els.btnSettings.addEventListener('click', openSettings);
els.btnCloseSettings.addEventListener('click', () => { closeSettings(); syncBack(); });
els.btnSaveAlerts.addEventListener('click', saveAlertSettings);
// ---- Consumo: vazão, correção da distância, média e calibração ----

dashboard.distFactor = distFactor;

function renderFuelSettings() {
  els.cfgInjFlow.value = injFlowLbH != null ? Number(injFlowLbH.toFixed(2)) : '';
  els.cfgDistFactor.value = (distFactor * 100).toFixed(1);
  els.injFlowHint.textContent = injFlowLbH
    ? `= ${(injFlowLbH * CC_MIN_PER_LB_H).toFixed(0)} cc/min. Aparece no painel quando há velocidade (VSS ou GPS).`
    : 'Aparece no painel quando há velocidade (VSS ou GPS). A Speeduino não guarda a vazão do bico (no TunerStudio fica no vehicle.properties).';
  const since = new Date(fuelTrip.since).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  const avg = fuelTrip.avgKml;
  els.tripSummary.textContent = `Desde ${since}: ${fuelTrip.km.toFixed(1)} km, ${fuelTrip.liters.toFixed(2)} L` +
    (avg != null ? ` → ${avg.toFixed(2)} km/l` : '');
}

/** Vazão nova: os litros já somados mudam na mesma proporção (média
 * coerente com a vazão nova sem precisar zerar). */
function setInjFlow(lbh) {
  const old = injFlowLbH;
  injFlowLbH = lbh > 0 ? lbh : null;
  speeduino.injFlowCcMin = injFlowLbH ? injFlowLbH * CC_MIN_PER_LB_H : null;
  if (injFlowLbH) localStorage.setItem(INJ_FLOW_KEY, String(injFlowLbH));
  else localStorage.removeItem(INJ_FLOW_KEY);
  if (old && injFlowLbH) fuelTrip.scaleLiters(injFlowLbH / old);
  dashboard.setTrip(fuelTrip);
}

function setDistFactor(f) {
  const old = distFactor;
  distFactor = f;
  localStorage.setItem(DIST_FACTOR_KEY, String(f));
  fuelTrip.scaleKm(f / old);
  dashboard.distFactor = f;
  dashboard.setTrip(fuelTrip);
}

function resetTrip() {
  fuelTrip.reset();
  dashboard.setTrip(fuelTrip);
  renderFuelSettings();
}

els.cfgInjFlow.addEventListener('change', () => {
  setInjFlow(parseFloat(els.cfgInjFlow.value));
  renderFuelSettings();
});

els.cfgDistFactor.addEventListener('change', () => {
  const pct = parseFloat(els.cfgDistFactor.value);
  if (pct > 0) setDistFactor(pct / 100);
  renderFuelSettings();
});

els.btnTripReset.addEventListener('click', () => {
  if (confirm('Zerar o consumo médio? Faça isso com o tanque cheio (e zere o hodômetro parcial do carro junto).')) resetTrip();
});

// No posto: litros que couberam → vazão do bico; km do hodômetro (bate com
// o GPS) → correção da distância. Os dois juntos deixam o km/l instantâneo
// e a média iguais ao real.
els.btnTripCalibrate.addEventListener('click', () => {
  const realL = parseFloat(els.cfgTripLiters.value);
  const realKm = parseFloat(els.cfgTripKm.value);
  const newFlow = injFlowLbH ? calibratedFactor(injFlowLbH, realL, fuelTrip.liters) : null;
  if (newFlow == null) {
    els.tripCalibrateStatus.textContent = injFlowLbH
      ? 'Digite os litros e rode antes com a média zerada.'
      : 'Defina antes a vazão do bico.';
    return;
  }
  const newDist = realKm > 0 ? calibratedFactor(distFactor, realKm, fuelTrip.km) : null;
  const lines = [
    `Litros: o app somou ${fuelTrip.liters.toFixed(2)}, couberam ${realL.toFixed(2)}.`,
    `Vazão do bico: ${injFlowLbH.toFixed(2)} → ${newFlow.toFixed(2)} lb/h.`,
  ];
  if (newDist != null) {
    lines.push(`Km: o app contou ${fuelTrip.km.toFixed(1)}, hodômetro ${realKm.toFixed(1)}.`);
    lines.push(`Correção da distância: ${(distFactor * 100).toFixed(1)}% → ${(newDist * 100).toFixed(1)}%.`);
  }
  lines.push('Aplicar e zerar a média pra próxima medição?');
  if (!confirm(lines.join('\n'))) return;
  const kmReal = newDist != null ? realKm : fuelTrip.km;
  setInjFlow(newFlow);
  if (newDist != null) setDistFactor(newDist);
  resetTrip();
  els.cfgTripLiters.value = '';
  els.cfgTripKm.value = '';
  els.tripCalibrateStatus.textContent = `Calibrado: real ${(kmReal / realL).toFixed(2)} km/l; ` +
    `bico ${newFlow.toFixed(2)} lb/h` + (newDist != null ? `, distância ${(newDist * 100).toFixed(1)}%.` : '.');
});

// Tocar em MÉDIA no painel = zerar (com confirmação).
dashboard.onReadoutTap = (key) => {
  if (key === 'trip' && confirm('Encheu o tanque? Zerar o consumo médio.')) resetTrip();
};

// ---- Hodômetro do car app ----
// Os km do VSS somam no km do carro lá (POST cars/:id/km com o total do
// vínculo; o car app soma só a diferença). Sincroniza a cada minuto, ao
// voltar a internet e ao sair da frente; offline, acumula aqui.

const odo = {
  summary: document.getElementById('odo-summary'),
  login: document.getElementById('odo-login'),
  pick: document.getElementById('odo-pick'),
  car: document.getElementById('odo-car'),
  btnLink: document.getElementById('btn-odo-link'),
  btnSend: document.getElementById('btn-odo-send'),
  btnUnlink: document.getElementById('btn-odo-unlink'),
  status: document.getElementById('odo-status'),
};
const ODO_SYNC_MS = 60_000;
let odoCars = null;     // carros da conta (GET me), carregados ao abrir o menu
let odoLogado = null;   // null = ainda não sabe
let odoErro = '';
let odoSyncing = false;

function renderOdometer() {
  const v = odometer.vinculado;
  odo.summary.hidden = !v;
  if (v) {
    const quando = odometer.ultimoEnvio
      ? new Date(odometer.ultimoEnvio).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
      : 'ainda não';
    odo.summary.textContent = `${odometer.carNome}: ${odometer.km.toFixed(1)} km contados neste aparelho, ` +
      `${odometer.pendente} a enviar. ` +
      (odometer.kmCar != null ? `No car app: ${odometer.kmCar.toLocaleString('pt-BR')} km. ` : '') +
      `Último envio: ${quando}.`;
  }
  odo.login.hidden = odoLogado !== false;
  odo.login.href = loginUrl();
  const escolher = !v && odoLogado === true;
  odo.pick.hidden = !escolher;
  odo.btnLink.hidden = !escolher;
  odo.btnLink.disabled = !odoCars?.length;
  odo.btnSend.hidden = !v;
  odo.btnSend.disabled = odoSyncing || odometer.pendente <= 0;
  odo.btnUnlink.hidden = !v;
  odo.status.textContent = odoErro ||
    (escolher && odoCars && !odoCars.length ? 'Nenhum carro seu no car app.' : '') ||
    (!v && odoLogado === null ? 'Consultando o car app…' : '');
}

async function loadOdometerCars() {
  try {
    const me = await api('me');
    odoLogado = !!me.logado;
    odoCars = me.hodometro || [];
    odo.car.replaceChildren(...odoCars.map((c) => {
      const o = document.createElement('option');
      o.value = c._id;
      o.textContent = [c.nome, c.placa].filter(Boolean).join(' · ');
      return o;
    }));
    if (odoErro === 'Faça login no car app para continuar enviando.' && odoLogado) odoErro = '';
  } catch (e) {
    odoErro = `Não consegui falar com o car app (${e.message}).`;
  }
  renderOdometer();
}

async function syncOdometer({ keepalive = false } = {}) {
  if (odoSyncing || odometer.pendente <= 0 || !navigator.onLine) return;
  odoSyncing = true;
  const carId = odometer.carId;
  try {
    const r = await api(`cars/${carId}/km`, { method: 'POST', body: odometer.pacote(), keepalive });
    if (odometer.carId === carId) odometer.confirmar(r);
    odoErro = '';
  } catch (e) {
    odoErro = e.status === 401 ? 'Faça login no car app para continuar enviando.'
      : `Envio recusado: ${e.message}. Os km continuam guardados aqui.`;
    if (e.status === 401) odoLogado = false;
  } finally {
    odoSyncing = false;
    renderOdometer();
  }
}

odo.btnLink.addEventListener('click', () => {
  const c = odoCars?.find((x) => x._id === odo.car.value);
  if (!c) return;
  odometer.vincular(c._id, [c.nome, c.placa].filter(Boolean).join(' · '), c.km ?? null);
  odoErro = '';
  renderOdometer();
});

odo.btnSend.addEventListener('click', () => syncOdometer());

odo.btnUnlink.addEventListener('click', async () => {
  await syncOdometer(); // manda o que falta antes, se der
  const p = odometer.pendente;
  const msg = p > 0
    ? `${p} km ainda não foram enviados e serão descartados. Desvincular mesmo assim?`
    : 'Desvincular? Os km deixam de somar no car app.';
  if (!confirm(msg)) return;
  odometer.desvincular();
  odoErro = '';
  renderOdometer();
});

setInterval(() => { syncOdometer(); if (!els.settingsPanel.hidden) renderOdometer(); }, ODO_SYNC_MS);
window.addEventListener('online', () => syncOdometer());
syncOdometer();

// ---- Log ----

function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fmtElapsed(ms) {
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600);
  const mm = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
  const ss = String(t % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

let logClock = null;

/** Estado do log no menu (botão grande de gravar / tempo + pausar + parar)
 * e na barra (REC vira parar, tempo e pausa aparecem). */
function updateLogUI() {
  const recording = mslLogger.isRecording();
  const paused = mslLogger.isPaused();

  els.btnLogStart.hidden = recording;
  els.logRecording.hidden = !recording;
  els.logRecording.classList.toggle('paused', paused);
  els.btnLogPause.innerHTML = paused ? `${ICONS.play}Continuar` : `${ICONS.pause}Pausar`;

  els.btnBarRec.innerHTML = recording ? ICONS.stop : ICONS.rec;
  els.btnBarRec.classList.toggle('recording', recording);
  els.btnBarRec.title = recording ? 'Parar log' : 'Gravar log';
  els.btnPauseLog.hidden = !recording;
  els.btnPauseLog.innerHTML = paused ? ICONS.play : ICONS.pause;
  els.barRecTime.hidden = !recording;
  els.barRecTime.classList.toggle('paused', paused);

  if (recording && !logClock) logClock = setInterval(tickLogClock, 1000);
  if (!recording && logClock) { clearInterval(logClock); logClock = null; }
  tickLogClock();
}

function tickLogClock() {
  if (!mslLogger.isRecording()) return;
  const text = fmtElapsed(mslLogger.elapsedMs());
  els.barRecTime.textContent = text;
  els.logTime.textContent = mslLogger.isPaused() ? `${text} pausado` : text;
}

function togglePause() {
  if (mslLogger.isPaused()) mslLogger.resume();
  else mslLogger.pause();
  updateLogUI();
}

// Log gravando quando o Android fechou o app (a tela do Chrome aparece e a
// página abre do zero): no celular continua NO MESMO ARQUIVO assim que a
// página abre, sem esperar a Speeduino (sem leitura, não sai linha) — o
// Time segue do início original, então a parada vira um salto no Time.
// O estado vai pro localStorage a cada flush (nome, início, Lambda2,
// tamanho gravado, hora): na reabertura, arquivo menor que o já gravado é
// avisado (diagnóstico do log que aparecia com 0 bytes).
const LOG_ACTIVE_KEY = 'efi.logActive';

function saveLogState(extra = {}) {
  let prev = {};
  try { prev = JSON.parse(localStorage.getItem(LOG_ACTIVE_KEY)) || {}; } catch {}
  localStorage.setItem(LOG_ACTIVE_KEY, JSON.stringify({ ...prev, ...mslLogger.state(), at: Date.now(), ...extra }));
}

mslLogger.onFlushed = (size) => { if (mslLogger.isRecording()) saveLogState({ size }); };
mslLogger.onError = (msg) => {
  const text = `⚠ Log: não está gravando no aparelho (${msg}) — tentando de novo`;
  els.logStatus.textContent = text;
  toast(text, 8000);
};

async function resumeLogAfterReload() {
  if (mslLogger.isRecording() || MslLogger.savesToChosenFile()) return;
  const raw = localStorage.getItem(LOG_ACTIVE_KEY);
  if (!raw) return;
  let st = null;
  try { st = JSON.parse(raw); } catch {}
  const msgs = [];
  diag(`log: retomando depois da recarga: ${st?.name ?? '?'}, ${st?.size ?? '?'} bytes gravados, ` +
    `último flush há ${st?.at ? fmtElapsed(Date.now() - st.at) : '?'}`);
  if (st && typeof st === 'object' && st.name && st.start) {
    const size = await withTimeout(deviceLogSize(st.name), 5000, 'tamanho do arquivo').catch((e) => {
      diag(`log: ${e.message}`);
      return null;
    });
    diag(`log: arquivo no aparelho tem ${size ?? 'nada (sumiu)'} bytes`);
    if (size == null) {
      msgs.push(`⚠ o arquivo ${st.name} sumiu do aparelho`);
    } else {
      if (st.size && size < st.size) msgs.push(`⚠ o arquivo tem ${fmtSize(size)}, mas ${fmtSize(st.size)} já tinham sido gravados`);
      try {
        await mslLogger.continueFile(st);
        saveLogState({ size });
        const gap = st.at ? ` (parado ${fmtElapsed(Date.now() - st.at)})` : '';
        msgs.unshift(`Log retomado no mesmo arquivo depois que o Android fechou o app${gap}`);
        diag(`log: retomado no mesmo arquivo (${mslLogger.storageMode()})`);
      } catch (e) {
        diag(`log: continuar falhou: ${e.message}`);
        msgs.push(`⚠ não deu pra continuar ${st.name}: ${e.message}`);
      }
    }
  }
  if (!mslLogger.isRecording()) {
    await startLog();
    if (mslLogger.isRecording()) msgs.unshift('Log retomado num arquivo novo (o anterior está na lista)');
    else msgs.push('⚠ não deu pra começar um log novo — toque em Gravar');
  }
  if (mslLogger.isRecording()) {
    updateLogUI();
    updateWakeLock();
    if (keeper.enabled && keeper.supported) msgs.push('toque na tela para seguir em segundo plano');
  }
  const msg = msgs.join(' — ');
  els.logStatus.textContent = msg;
  toast(msg, 8000);
}

async function startLog() {
  try {
    await mslLogger.start();
    saveLogState({ size: 0 });
    diag(`log: começou ${mslLogger.state().name} (${mslLogger.storageMode() ?? 'arquivo escolhido'})`);
    if (mslLogger.storageMode() === 'memory') {
      const msg = 'Sem acesso ao armazenamento do aparelho: o log fica só na memória e se perde se o app fechar antes de parar.';
      els.logStatus.textContent = msg;
      toast(msg, 8000);
    }
    updateLogUI();
    updateWakeLock();
    syncBack();
  } catch (e) {
    // AbortError = usuário cancelou o diálogo "Salvar como" — não é erro.
    if (e.name !== 'AbortError') {
      console.error(e);
      diag(`log: falha ao iniciar: ${e.message || e}`);
      els.logStatus.textContent = 'Falha ao iniciar log: ' + (e.message || e);
    }
  }
}

async function stopLog() {
  diag(`log: parado no botão (${mslLogger.rowCount} linhas nesta abertura)`);
  localStorage.removeItem(LOG_ACTIVE_KEY);
  await mslLogger.stop();
  updateLogUI();
  updateWakeLock();
  syncBack();
  if (!MslLogger.savesToChosenFile()) {
    els.logStatus.textContent = 'Log baixado (pasta Downloads). Fica também na lista abaixo.';
    renderDeviceLogs();
  }
}

// Logs gravados no celular (armazenamento do site): ficam aqui até apagar,
// pra baixar de novo se o download se perdeu ou a aba morreu no meio.
async function renderDeviceLogs() {
  const logs = await listDeviceLogs();
  els.deviceLogs.innerHTML = '';
  els.deviceLogs.hidden = logs.length === 0;
  for (const log of logs) {
    const row = document.createElement('div');
    row.className = 'log-file';
    const label = document.createElement('div');
    label.className = 'log-file-name';
    label.textContent = log.name;
    const size = document.createElement('small');
    size.textContent = fmtSize(log.size);
    label.appendChild(size);
    const btnGet = document.createElement('button');
    btnGet.className = 'icon-btn';
    btnGet.title = 'Baixar';
    btnGet.setAttribute('aria-label', `Baixar ${log.name}`);
    btnGet.innerHTML = ICONS.download;
    btnGet.addEventListener('click', () => downloadDeviceLog(log.name));
    const btnDel = document.createElement('button');
    btnDel.className = 'icon-btn del';
    btnDel.title = 'Apagar';
    btnDel.setAttribute('aria-label', `Apagar ${log.name}`);
    btnDel.innerHTML = ICONS.trash;
    btnDel.addEventListener('click', async () => {
      if (!confirm(`Apagar ${log.name} do aparelho?`)) return;
      await deleteDeviceLog(log.name);
      renderDeviceLogs();
    });
    row.append(label, btnGet, btnDel);
    els.deviceLogs.appendChild(row);
  }
}

els.btnLogStart.addEventListener('click', startLog);
els.btnLogStop.addEventListener('click', stopLog);
els.btnPauseLog.addEventListener('click', togglePause);
els.btnLogPause.addEventListener('click', togglePause);
// REC da barra: grava sem abrir o menu; gravando, parar pede confirmação
// (toque sem querer dirigindo não encerra o arquivo).
els.btnBarRec.addEventListener('click', () => {
  if (!mslLogger.isRecording()) startLog();
  else if (confirm('Parar o log?')) stopLog();
});
els.chipLink.addEventListener('click', openSettings);

els.btnConnect.addEventListener('click', () => connect(false));
els.btnConnectBt.addEventListener('click', () => connect(true));
els.btnDisconnect.addEventListener('click', disconnect);
els.btnConnectSpeeduino.addEventListener('click', () => connectSpeeduino(false));
els.btnConnectSpeeduinoBt.addEventListener('click', () => connectSpeeduino(true));
els.btnDisconnectSpeeduino.addEventListener('click', disconnectSpeeduino);

if (!serialAvailable()) {
  setStatus('Sem acesso a USB/serial neste navegador — use o Chrome');
  setSpeeduinoStatus('Sem acesso a USB/serial');
  els.btnConnect.disabled = true;
  els.btnConnectSpeeduino.disabled = true;
}
renderDeviceLogs();

// ---- Tela sempre ligada ----
// Com o celular no painel do carro, a tela apagar no meio do teste derruba
// tudo: o navegador suspende a aba (para o poll e o log). Fica ligada
// enquanto houver conexão ou log; o sistema solta a trava quando a aba sai
// da frente, então ela é pedida de novo ao voltar.
let wakeLock = null;

async function updateWakeLock() {
  // Conta também quem está reconectando: a tela apagar no meio piora tudo.
  const wanted = elmLink.up || elmLink.wanted || speeduinoLink.up || speeduinoLink.wanted ||
    mslLogger.isRecording();
  keeper.set(wanted);
  renderBackgroundState();
  if (!('wakeLock' in navigator)) return;
  if (wanted && !wakeLock && document.visibilityState === 'visible') {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (e) {
      console.warn('[wakeLock]', e);
    }
  } else if (!wanted && wakeLock) {
    await wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

// ---- Segundo plano ----
// Tom inaudível enquanto há conexão ou log (background.js): sem ele o Chrome
// segura os timers da aba escondida e o Android congela o app com a tela
// apagada. O áudio só pode começar num toque, então todo toque destrava.
const BACKGROUND_KEY = 'efi.background';
const keeper = new BackgroundKeeper();
keeper.enabled = localStorage.getItem(BACKGROUND_KEY) !== '0';
els.cfgBackground.checked = keeper.enabled;
els.cfgBackground.disabled = !keeper.supported;
els.cfgBackground.addEventListener('change', () => {
  keeper.setEnabled(els.cfgBackground.checked);
  localStorage.setItem(BACKGROUND_KEY, els.cfgBackground.checked ? '1' : '0');
  renderBackgroundState();
});
// Todo toque também arma o voltar (log retomado sem toque fica sem a entrada
// extra no histórico até a primeira interação).
document.addEventListener('pointerdown', () => { keeper.unlock(); syncBack(); }, { capture: true });

function renderBackgroundState() {
  els.bgState.textContent = keeper.state;
}

let toastTimer = null;
function toast(text, ms = 3000) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

// O Chrome avisa antes de congelar ou descartar a página: última chance de
// gravar o log pendente e o consumo somado.
function persistNow() {
  mslLogger.flush();
  fuelTrip.save();
  odometer.save();
}
document.addEventListener('freeze', () => { diag('página congelada pelo Chrome'); persistNow(); });
document.addEventListener('resume', () => diag('página descongelada'));
window.addEventListener('pagehide', (ev) => { diag(`página saindo${ev.persisted ? ' (cache)' : ''}`); persistNow(); });
// Pede pro navegador não apagar o armazenamento do site (consumo somado,
// calibração, logs) quando o aparelho fica sem espaço.
navigator.storage?.persist?.().catch(() => {});

// Saindo da frente: grava já o log pendente (a aba pode morrer lá atrás).
// Voltando: se a leitura morreu enquanto estava atrás, reconecta, e mostra
// quanto o log andou lá atrás (é o teste de que o segundo plano funciona
// neste aparelho: ~10 linhas/s com a Speeduino respondendo).
let hiddenAt = null;
let rowsAtHide = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    diag(`app foi pra trás${mslLogger.isRecording() ? `, log com ${mslLogger.rowCount} linhas` : ''}`);
    persistNow();
    syncOdometer({ keepalive: true });
    hiddenAt = Date.now();
    rowsAtHide = mslLogger.rowCount;
  } else {
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    diag(`app voltou pra frente${hiddenAt ? ` depois de ${fmtElapsed(away)}` : ''}` +
      (mslLogger.isRecording() ? `, log com ${mslLogger.rowCount} linhas` : ''));
    speeduinoLink.check();
    elmLink.check();
    if (away > 5000 && mslLogger.isRecording()) {
      const rows = mslLogger.rowCount - rowsAtHide;
      const pct = Math.min(100, Math.round((rows / (away / 100)) * 100));
      const msg = `Em segundo plano ${fmtElapsed(away)}: ${rows} linhas no log (${pct}% do esperado)`;
      els.logStatus.textContent = msg;
      toast(msg, 6000);
    }
    hiddenAt = null;
  }
  updateWakeLock();
});

// ---- Voltar (botão/gesto do Android, PWA instalado) ----
// Sem entrada no histórico, o voltar fecha o app. Enquanto houver o que
// desfazer (Configurações aberta, tela alternada) ou log gravando, fica UMA
// entrada extra; o voltar consome ela e o popstate decide: fecha as
// Configurações, volta pra tela anterior, ou — gravando — avisa e só deixa
// sair num segundo voltar em até 3s. A entrada é criada dentro de um toque
// (o Chrome pula no voltar entrada criada sem interação do usuário).
let screenToggled = false;
let backArmed = history.state?.efi === 1; // recarga em cima da entrada extra
let ignorePops = 0;
let exitWindow = null;

function backNeeded() {
  return !els.settingsPanel.hidden || screenToggled || (mslLogger.isRecording() && !exitWindow);
}

function syncBack() {
  const needed = backNeeded();
  if (needed && !backArmed) {
    history.pushState({ efi: 1 }, '');
    backArmed = true;
  } else if (!needed && backArmed) {
    backArmed = false;
    ignorePops++;
    history.back();
  }
}

window.addEventListener('popstate', () => {
  if (ignorePops > 0) { ignorePops--; return; }
  backArmed = false;
  if (!els.settingsPanel.hidden) {
    closeSettings();
  } else if (screenToggled) {
    toggleScreen();
    screenToggled = false;
  } else if (mslLogger.isRecording()) {
    toast('Gravando log — volte de novo para sair');
    exitWindow = setTimeout(() => { exitWindow = null; syncBack(); }, 3000);
    return;
  }
  syncBack();
});

// Abertura da página: recarga depois que o Android descartou a aba é o caso
// que interessa (wasDiscarded) — fica no registro com o que estava ativo.
{
  const nav = performance.getEntriesByType?.('navigation')?.[0]?.type ?? '?';
  const ativos = [
    localStorage.getItem('efi.device.speeduino') && 'Speeduino',
    localStorage.getItem('efi.device.elm327') && 'OBD2',
    localStorage.getItem(LOG_ACTIVE_KEY) && 'log',
  ].filter(Boolean);
  diag(`página aberta: ${VERSION}, ${nav}${document.wasDiscarded ? ', aba tinha sido descartada pelo Chrome' : ''}` +
    (ativos.length ? `; lembrados: ${ativos.join(', ')}` : ''));
}

// Dispositivos lembrados: reabre sem seletor (recarga da aba, app reaberto).
if (serialAvailable()) {
  updateConnectButtons();
  speeduinoLink.restore();
  elmLink.restore();
}
resumeLogAfterReload().catch((e) => {
  diag(`log: retomada quebrou: ${e.message || e}`);
  const msg = `⚠ não deu pra retomar o log: ${e.message || e} — toque em Gravar`;
  els.logStatus.textContent = msg;
  toast(msg, 8000);
});

// ---- Diagnóstico ----
function renderDiag() {
  if (els.diagBox.open) {
    els.diagText.textContent = diagText() || '(vazio)';
    els.diagText.scrollTop = els.diagText.scrollHeight;
  }
}
els.diagBox.addEventListener('toggle', renderDiag);
onDiag(renderDiag);
els.btnDiagCopy.addEventListener('click', async () => {
  const text = `efi ${VERSION} · ${navigator.userAgent}\n${diagText()}`;
  try {
    await navigator.clipboard.writeText(text);
    toast('Registro copiado');
  } catch {
    els.diagBox.open = true;
    renderDiag();
    toast('Não deu pra copiar: selecione o texto do registro');
  }
});
els.btnDiagClear.addEventListener('click', () => {
  if (confirm('Limpar o registro de diagnóstico?')) diagClear();
});

// ---- Firmware ----
// O gravador online (gravar.html) vai pra produção; a tela de dev
// (firmware.html, backend local /api/fw) não (ver Dockerfile): sem ela,
// some só o link de dev.
const firmwareDevLink = document.getElementById('firmware-dev-link');
fetch('firmware.html', { method: 'HEAD' })
  .then((r) => { if (!r.ok) firmwareDevLink.hidden = true; })
  .catch(() => { firmwareDevLink.hidden = true; });

// ---- PWA ----
// Fora do localhost: em dev, o cache do service worker mostraria a versão
// anterior de cada arquivo editado na primeira recarga.
const devHost = ['localhost', '127.0.0.1'].includes(location.hostname);
if ('serviceWorker' in navigator && !devHost) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('[sw]', e));
}
