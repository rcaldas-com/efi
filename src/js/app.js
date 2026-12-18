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
import { Elm327Manager } from './elm327.js';
import { SpeeduinoManager } from './speeduino.js';
import { LambdaChartView } from './lambdaChart.js';
import { DashboardView } from './dashboard.js';
import { AlertManager } from './alerts.js';
import { MslLogger, listDeviceLogs, downloadDeviceLog, deleteDeviceLog } from './mslLogger.js';
import { FuelTrip, calibratedFactor, CC_MIN_PER_LB_H } from './fuelTrip.js';
import { serialAvailable } from './usbSerial.js';
import { DeviceLink } from './deviceLink.js';

const POLL_INTERVAL_MS = 50; // igual ao Android — os PIDs/timeouts do ELM327 já controlam o ritmo real
const ALERT_CHECK_INTERVAL_MS = 3000; // cadência lenta de voltagem/água na tela de lambda

const els = {
  btnSettings: document.getElementById('btn-settings'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  settingsPanel: document.getElementById('settings-panel'),
  barVoltage: document.getElementById('bar-voltage'),
  btnPauseLog: document.getElementById('btn-pause-log'),
  btnToggleScreen: document.getElementById('btn-toggle-screen'),

  btnConnect: document.getElementById('btn-connect'),
  btnDisconnect: document.getElementById('btn-disconnect'),
  status: document.getElementById('status'),
  btnConnectSpeeduino: document.getElementById('btn-connect-speeduino'),
  btnDisconnectSpeeduino: document.getElementById('btn-disconnect-speeduino'),
  statusSpeeduino: document.getElementById('status-speeduino'),

  chartCanvas: document.getElementById('chart'),
  dashboardCanvas: document.getElementById('dashboard'),
  alertBanner: document.getElementById('alert-banner'),

  cfgVoltageMin: document.getElementById('cfg-voltage-min'),
  cfgVoltageHyst: document.getElementById('cfg-voltage-hyst'),
  cfgTempMax: document.getElementById('cfg-temp-max'),
  cfgTempHyst: document.getElementById('cfg-temp-hyst'),
  cfgInjFlow: document.getElementById('cfg-inj-flow'),
  injFlowHint: document.getElementById('inj-flow-hint'),
  cfgFuelFactor: document.getElementById('cfg-fuel-factor'),
  tripSummary: document.getElementById('trip-summary'),
  btnTripReset: document.getElementById('btn-trip-reset'),
  cfgTripLiters: document.getElementById('cfg-trip-liters'),
  btnTripCalibrate: document.getElementById('btn-trip-calibrate'),
  tripCalibrateStatus: document.getElementById('trip-calibrate-status'),
  btnSaveAlerts: document.getElementById('btn-save-alerts'),

  btnLogStart: document.getElementById('btn-log-start'),
  btnLogStop: document.getElementById('btn-log-stop'),
  logStatus: document.getElementById('log-status'),
  deviceLogs: document.getElementById('device-logs'),
  firmwareSection: document.getElementById('firmware-section'),
};

const elm327 = new Elm327Manager();
const speeduino = new SpeeduinoManager();
// Vazão do bico pro consumo instantâneo — a Speeduino não guarda (no
// TunerStudio fica no vehicle.properties do projeto), então fica aqui.
// Em lb/h (como vem na especificação do bico); o cálculo usa cc/min.
const INJ_FLOW_KEY = 'efi.injFlowLbH';
const FUEL_FACTOR_KEY = 'efi.fuelFactor';
let injFlowLbH = parseFloat(localStorage.getItem(INJ_FLOW_KEY)) || null;
speeduino.injFlowCcMin = injFlowLbH ? injFlowLbH * CC_MIN_PER_LB_H : null;
speeduino.fuelFactor = parseFloat(localStorage.getItem(FUEL_FACTOR_KEY)) || 1;
// Consumo médio desde o último abastecimento.
const fuelTrip = new FuelTrip();
const chart = new LambdaChartView(els.chartCanvas);
const dashboard = new DashboardView(els.dashboardCanvas);
const alertManager = new AlertManager();
const mslLogger = new MslLogger();

// Volta na tela em que estava (o Android recarrega a aba em segundo plano).
let screen = localStorage.getItem('efi.screen') === 'dashboard' ? 'dashboard' : 'lambda';
let polling = false;
let pollTimer = null;
let lastAlertCheckTime = 0;

let speeduinoPolling = false;
let speeduinoPollTimer = null;
let lastSpeeduinoData = null;

function setStatus(text) {
  els.status.textContent = text;
}

function setSpeeduinoStatus(text) {
  els.statusSpeeduino.textContent = text;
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
  const elmOn = elmLink.up || elmLink.wanted;
  els.btnConnect.hidden = elmOn;
  els.btnConnect.disabled = false;
  els.btnDisconnect.hidden = !elmOn;
  const sdOn = speeduinoLink.up || speeduinoLink.wanted;
  els.btnConnectSpeeduino.hidden = sdOn;
  els.btnConnectSpeeduino.disabled = false;
  els.btnDisconnectSpeeduino.hidden = !sdOn;
}

const elmLink = new DeviceLink({
  storageKey: 'efi.device.elm327',
  manager: elm327,
  setup: (port) => elm327.connect(port),
  onStatus: setStatus,
  onUp: () => {
    setStatus('Conectado');
    updateConnectButtons();
    startPolling();
    updateWakeLock();
  },
  onDown: () => {
    stopPolling();
    updateConnectButtons();
    updateWakeLock();
  },
});

async function connect() {
  els.btnConnect.disabled = true;
  setStatus('Conectando…');
  try {
    await elmLink.connectNew();
  } catch (e) {
    console.error(e);
    setStatus('Falha ao conectar: ' + (e.message || e));
    els.btnConnect.disabled = false;
  }
}

async function disconnect() {
  await elmLink.disconnect();
  chart.clearData();
  dashboard.clearData();
  setStatus('Desconectado');
  updateConnectButtons();
  updateWakeLock();
}

function startPolling() {
  if (polling) return;
  polling = true;
  lastAlertCheckTime = 0; // lê voltagem/temperatura já no primeiro ciclo
  pollLoop();
}

function stopPolling() {
  polling = false;
  if (pollTimer) clearTimeout(pollTimer);
}

async function pollLoop() {
  if (!polling || !elm327.isConnected()) return;
  if (!elm327.session.isReading()) { elmLink.check(); return; }
  // Exceção solta aqui matava o loop em silêncio (tela parada, porta "aberta").
  try {
    await pollOnce();
  } catch (e) {
    console.warn('[ELM327] poll:', e);
  }
  if (polling) {
    pollTimer = setTimeout(pollLoop, POLL_INTERVAL_MS);
  }
}

async function pollOnce() {
  // Gravando, o ELM327 fica dedicado a lambda banco 1/2 o tempo todo, não
  // importa a tela — é a única fonte que existe (as sondas estão na
  // injeção original, não na Speeduino) e o log precisa disso ao vivo.
  const recording = mslLogger.isRecording();

  if (screen === 'lambda' || recording) {
    const data = await elm327.readLambdaData();
    mslLogger.updateObd2Lambda(data.o2s1Lambda, data.o2s5Lambda);

    if (screen === 'lambda') {
      chart.addData(data.o2s1Lambda, data.o2s5Lambda);
    } else if (screen === 'dashboard') {
      // Gravando com o dashboard na frente: nada de consultar o ELM327
      // pros PIDs dele (CLT/IAT/velocidade), isso atrasaria o lambda que o
      // log está contando pra ter ao vivo — usa o que a Speeduino já
      // entrega de graça, em porta/thread própria, sem custo nenhum aqui.
      updateDashboardFromSpeeduino();
    }
    await pollSlowAlerts();
  } else if (screen === 'dashboard') {
    const data = await elm327.readDashboardData();
    // Dashboard já lê voltagem+temperatura toda vez (não faz PIDs de
    // lambda), então os alertas usam esses mesmos dados.
    if (data.batteryVoltage != null) setBatteryVoltage(data.batteryVoltage);
    dashboard.updateData(data);
    renderAlerts(alertManager.evaluate(data.batteryVoltage, data.coolantTemp));
  }
}

/** Dashboard durante gravação, sem tocar no ELM327: usa o que a Speeduino
 * (porta própria, atualizando sempre) já tem. */
function updateDashboardFromSpeeduino() {
  const sd = lastSpeeduinoData;
  const data = { timestamp: Date.now() };
  if (sd) {
    data.rpm = sd.rpm;
    data.coolantTemp = sd.coolantC;
    data.intakeAirTemp = sd.iatC;
    data.batteryVoltage = sd.batteryV;
  }
  dashboard.updateData(data);
  renderAlerts(alertManager.evaluate(data.batteryVoltage, data.coolantTemp));
}

/** Consultas leves de fundo (voltagem, água) na cadência lenta — rodam na
 * tela de lambda pra não roubar banda dela, mantendo os alertas vivos
 * durante um teste de pista mesmo sem trocar de tela. */
async function pollSlowAlerts() {
  const now = Date.now();
  if (now - lastAlertCheckTime < ALERT_CHECK_INTERVAL_MS) return;
  lastAlertCheckTime = now;

  const v = await elm327.readBatteryVoltage();
  const temp = await elm327.readCoolantTemp();
  if (v != null) setBatteryVoltage(v);
  renderAlerts(alertManager.evaluate(v, temp));
}

// ---- Speeduino ----

// ~8 leituras falhas seguidas (500ms de timeout cada) ≈ 4s sem resposta =
// conexão morta. Motor desligado não conta: a placa vive da USB e responde.
const SPEEDUINO_MAX_FAILURES = 8;

const speeduinoLink = new DeviceLink({
  storageKey: 'efi.device.speeduino',
  manager: speeduino,
  maxFailures: SPEEDUINO_MAX_FAILURES,
  setup: async (port) => {
    await speeduino.connect(port);
    const ok = await speeduino.verifySignature();
    if (!ok) throw new Error('assinatura não confere — porta errada?');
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
    setSpeeduinoStatus('Speeduino conectada');
    updateConnectButtons();
    startSpeeduinoPolling();
    updateWakeLock();
    resumeLogAfterReload();
  },
  onDown: () => {
    stopSpeeduinoPolling();
    dashboard.setSpeeduinoStale(true);
    updateConnectButtons();
    updateWakeLock();
  },
});

async function connectSpeeduino() {
  els.btnConnectSpeeduino.disabled = true;
  setSpeeduinoStatus('Conectando…');
  try {
    await speeduinoLink.connectNew();
  } catch (e) {
    console.error(e);
    setSpeeduinoStatus('Falha ao conectar: ' + (e.message || e));
    els.btnConnectSpeeduino.disabled = false;
  }
}

async function disconnectSpeeduino() {
  await speeduinoLink.disconnect();
  lastSpeeduinoData = null;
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
      mslLogger.updateSpeeduino(data);
      fuelTrip.add(data.fuelLph, data.vssKmh, data.timestamp);
      dashboard.setTrip(fuelTrip);
      lastSpeeduinoData = data;
      dashboard.updateSpeeduinoData(data);
      // Sem OBD2 o pollLoop do ELM327 nem roda: gráfico de lambda, tensão na
      // barra e alertas saem da Speeduino.
      if (!elm327.isConnected()) {
        if (screen === 'lambda') chart.addData(data.lambda ?? null, null);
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
  els.btnToggleScreen.textContent = screen === 'lambda' ? '⚙' : 'λ';
}

function toggleScreen() {
  screen = screen === 'lambda' ? 'dashboard' : 'lambda';
  localStorage.setItem('efi.screen', screen);
  applyScreen();
}

els.btnToggleScreen.addEventListener('click', toggleScreen);
applyScreen();

// ---- Configurações (painel atrás do ☰) ----

function openSettings() {
  els.cfgVoltageMin.value = alertManager.voltageMin;
  els.cfgVoltageHyst.value = alertManager.voltageHysteresis;
  els.cfgTempMax.value = alertManager.tempMax;
  els.cfgTempHyst.value = alertManager.tempHysteresis;
  els.cfgInjFlow.value = injFlowLbH ?? '';
  renderFuelSettings();
  els.settingsPanel.hidden = false;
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
els.btnCloseSettings.addEventListener('click', closeSettings);
els.btnSaveAlerts.addEventListener('click', saveAlertSettings);
// ---- Consumo: vazão, correção, média e calibração ----

function renderFuelSettings() {
  els.cfgFuelFactor.value = (speeduino.fuelFactor * 100).toFixed(1);
  els.injFlowHint.textContent = injFlowLbH
    ? `= ${(injFlowLbH * CC_MIN_PER_LB_H).toFixed(0)} cc/min. Aparece no painel quando a tune tem VSS.`
    : 'Aparece no painel quando a tune tem VSS. A Speeduino não guarda a vazão do bico (no TunerStudio fica no vehicle.properties).';
  const since = new Date(fuelTrip.since).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  const avg = fuelTrip.avgKml;
  els.tripSummary.textContent = `Desde ${since}: ${fuelTrip.km.toFixed(1)} km, ${fuelTrip.liters.toFixed(2)} L` +
    (avg != null ? ` → ${avg.toFixed(2)} km/l` : '');
}

function setFuelFactor(f) {
  const old = speeduino.fuelFactor;
  speeduino.fuelFactor = f;
  localStorage.setItem(FUEL_FACTOR_KEY, String(f));
  // Litros já somados passam a valer com a correção nova.
  fuelTrip.scaleLiters(f / old);
  dashboard.setTrip(fuelTrip);
}

function resetTrip() {
  fuelTrip.reset();
  dashboard.setTrip(fuelTrip);
  renderFuelSettings();
}

els.cfgInjFlow.addEventListener('change', () => {
  const v = parseFloat(els.cfgInjFlow.value);
  injFlowLbH = v > 0 ? v : null;
  speeduino.injFlowCcMin = injFlowLbH ? injFlowLbH * CC_MIN_PER_LB_H : null;
  if (injFlowLbH) localStorage.setItem(INJ_FLOW_KEY, String(v));
  else localStorage.removeItem(INJ_FLOW_KEY);
  renderFuelSettings();
});

els.cfgFuelFactor.addEventListener('change', () => {
  const pct = parseFloat(els.cfgFuelFactor.value);
  if (pct > 0) setFuelFactor(pct / 100);
  renderFuelSettings();
});

els.btnTripReset.addEventListener('click', () => {
  if (confirm('Zerar o consumo médio? Faça isso com o tanque cheio.')) resetTrip();
});

els.btnTripCalibrate.addEventListener('click', () => {
  const real = parseFloat(els.cfgTripLiters.value);
  const f = calibratedFactor(speeduino.fuelFactor, real, fuelTrip.liters);
  if (f == null) {
    els.tripCalibrateStatus.textContent = 'Digite os litros e rode antes com a média zerada.';
    return;
  }
  const computed = fuelTrip.liters;
  const msg = `O app somou ${computed.toFixed(2)} L; couberam ${real.toFixed(2)} L.\n` +
    `Correção ${(speeduino.fuelFactor * 100).toFixed(1)}% → ${(f * 100).toFixed(1)}%. ` +
    'Aplicar e zerar a média pra próxima medição?';
  if (!confirm(msg)) return;
  const kml = fuelTrip.km / real;
  setFuelFactor(f);
  resetTrip();
  els.cfgTripLiters.value = '';
  els.tripCalibrateStatus.textContent = `Calibrado: real ${kml.toFixed(2)} km/l, correção ${(f * 100).toFixed(1)}%.`;
});

// Tocar em MÉDIA no painel = zerar (com confirmação).
dashboard.onReadoutTap = (key) => {
  if (key === 'trip' && confirm('Encheu o tanque? Zerar o consumo médio.')) resetTrip();
};

// ---- Log ----

function updateLogUI() {
  const recording = mslLogger.isRecording();
  const paused = mslLogger.isPaused();

  els.btnLogStart.hidden = recording;
  els.btnLogStop.hidden = !recording;
  els.logStatus.textContent = recording ? (paused ? 'Log pausado' : 'Gravando log…') : '';

  // Pausa/retoma fica na barra inferior, acessível em qualquer tela
  // enquanto grava (mesmo botão único do APK, texto/cor trocam de estado).
  els.btnPauseLog.hidden = !recording;
  els.btnPauseLog.textContent = paused ? '►' : 'II';
  els.btnPauseLog.style.color = paused ? '#81c784' : '#ff5252';
}

// Log gravando quando a aba morreu: no celular (sem diálogo de arquivo, não
// precisa de toque) começa outro sozinho assim que a Speeduino volta. O
// pedaço anterior fica na lista de logs do aparelho.
const LOG_ACTIVE_KEY = 'efi.logActive';

function resumeLogAfterReload() {
  if (mslLogger.isRecording() || MslLogger.savesToChosenFile()) return;
  if (localStorage.getItem(LOG_ACTIVE_KEY) !== '1') return;
  startLog().then(() => {
    if (mslLogger.isRecording()) els.logStatus.textContent = 'Log retomado num arquivo novo (o anterior está na lista abaixo)';
  });
}

async function startLog() {
  try {
    await mslLogger.start();
    localStorage.setItem(LOG_ACTIVE_KEY, '1');
    updateLogUI();
    updateWakeLock();
  } catch (e) {
    // AbortError = usuário cancelou o diálogo "Salvar como" — não é erro.
    if (e.name !== 'AbortError') {
      console.error(e);
      els.logStatus.textContent = 'Falha ao iniciar log: ' + (e.message || e);
    }
  }
}

async function stopLog() {
  localStorage.removeItem(LOG_ACTIVE_KEY);
  await mslLogger.stop();
  updateLogUI();
  updateWakeLock();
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
    row.className = 'settings-row';
    const label = document.createElement('span');
    label.textContent = `${log.name} (${(log.size / 1024).toFixed(0)} kB)`;
    const btnGet = document.createElement('button');
    btnGet.textContent = 'Baixar';
    btnGet.addEventListener('click', () => downloadDeviceLog(log.name));
    const btnDel = document.createElement('button');
    btnDel.textContent = 'Apagar';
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
els.btnPauseLog.addEventListener('click', () => {
  if (mslLogger.isPaused()) mslLogger.resume();
  else mslLogger.pause();
  updateLogUI();
});

els.btnConnect.addEventListener('click', connect);
els.btnDisconnect.addEventListener('click', disconnect);
els.btnConnectSpeeduino.addEventListener('click', connectSpeeduino);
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

// Saindo da frente: grava já o log pendente (a aba pode morrer lá atrás).
// Voltando: se a leitura morreu enquanto estava atrás, reconecta.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    mslLogger.flush();
    fuelTrip.save();
  } else {
    speeduinoLink.check();
    elmLink.check();
  }
  updateWakeLock();
});

// Dispositivos lembrados: reabre sem seletor (recarga da aba, app reaberto).
if (serialAvailable()) {
  updateConnectButtons();
  speeduinoLink.restore();
  elmLink.restore();
}

// ---- Firmware ----
// A tela de firmware depende do backend local (/api/fw) e não vai pra
// produção por enquanto (ver Dockerfile): sem ela, some o link.
fetch('firmware.html', { method: 'HEAD' })
  .then((r) => { if (!r.ok) els.firmwareSection.hidden = true; })
  .catch(() => { els.firmwareSection.hidden = true; });

// ---- PWA ----
// Fora do localhost: em dev, o cache do service worker mostraria a versão
// anterior de cada arquivo editado na primeira recarga.
const devHost = ['localhost', '127.0.0.1'].includes(location.hostname);
if ('serviceWorker' in navigator && !devHost) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('[sw]', e));
}
