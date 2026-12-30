// Seção "Bluetooth do slot" da tela de firmware: detecta o HC-05/HC-06
// encaixado na Speeduino v0.4 ou v0.3 e grava nome, PIN e 115200 por ele, com a ECU
// ligada na USB (lógica em btConfig.js; firmware precisa do BT_AT_CONFIG).
// Independente do backend de builds: funciona só com o navegador.
import { SpeeduinoManager } from './speeduino.js';
import { BtConfigurator, describe, validateName, validatePin } from './btConfig.js';

const $ = (id) => document.getElementById(id);

let ecu = null;
let conf = null;
let info = null;
let ocupado = false;

function log(texto) {
  const el = $('bt-log');
  el.hidden = false;
  el.textContent += `${texto}\n`;
  el.scrollTop = el.scrollHeight;
}

function atualizar() {
  const conectado = !!ecu?.isConnected();
  $('bt-conectar').hidden = conectado;
  $('bt-desconectar').hidden = !conectado;
  $('bt-detectar').disabled = !conectado || ocupado;
  $('bt-conectar').disabled = ocupado;
  $('bt-desconectar').disabled = ocupado;
  $('bt-form').hidden = !conectado || !info;
  $('bt-gravar').disabled = ocupado;
  $('bt-info').textContent = info ? describe(info) : '';
}

async function tarefa(fn) {
  if (ocupado) return;
  ocupado = true;
  atualizar();
  try {
    await fn();
  } catch (e) {
    log(`✗ ${e.message}`);
  } finally {
    ocupado = false;
    atualizar();
  }
}

async function desconectar() {
  info = null;
  conf = null;
  if (ecu) await ecu.disconnect().catch(() => {});
  ecu = null;
}

$('bt-conectar').addEventListener('click', () => tarefa(async () => {
  $('bt-log').textContent = '';
  ecu = new SpeeduinoManager();
  try {
    await ecu.connect();
  } catch (e) {
    ecu = null;
    if (e.name === 'NotFoundError') return; // fechou o seletor
    throw e;
  }
  if (ecu.session.bluetooth) {
    await desconectar();
    throw new Error('escolha a porta USB da ECU: pelo Bluetooth o caminho é o próprio módulo que vamos configurar');
  }
  if (!(await ecu.verifySignature())) {
    await desconectar();
    throw new Error('não respondeu como Speeduino (TunerStudio aberto na mesma porta?)');
  }
  conf = new BtConfigurator(ecu, { log });
  log('✓ Speeduino conectada pela USB');
}));

$('bt-desconectar').addEventListener('click', () => tarefa(async () => {
  await desconectar();
  log('desconectado');
}));

$('bt-detectar').addEventListener('click', () => tarefa(async () => {
  info = null;
  atualizar();
  info = await conf.detect();
  log(`✓ ${describe(info)}`);
  const nome = $('bt-form').elements.nome;
  if (!nome.value && info.name && validateName(info.name)) nome.value = info.name;
}));

$('bt-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  const name = f.nome.value.trim();
  const pin = f.pin.value.trim();
  if (!validateName(name)) { log('✗ nome: 1 a 20 caracteres, só letras, números, - e _'); return; }
  if (!validatePin(pin)) { log('✗ PIN: 4 dígitos'); return; }
  if (!confirm(`Gravar no ${info.type}: nome "${name}", PIN ${pin}, 115200?`)) return;
  tarefa(async () => {
    const r = await conf.configure(info, { name, pin });
    log(`${r.verified ? '✓' : '⚠'} ${r.message}`);
    info = null; // o estado mudou: detectar de novo pra ver
  });
});

if (!('serial' in navigator) && !('usb' in navigator)) {
  $('bt-conectar').disabled = true;
  log('Este navegador não fala com a USB (precisa de Chrome/Edge).');
}
atualizar();
