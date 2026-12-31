// Gravador online: o dono do carro (ou o admin) grava na Speeduino o
// firmware homologado do carro, com as opções que o admin liberou. Login,
// carros, versões e .hex vêm da API do car app (/api/efi, mesmo banco do
// controle de manutenções; cookie de sessão do domínio .rcaldas.com); a
// gravação é aqui no navegador (flasher.js). Gravou → vira manutenção do
// carro lá. O .hex é sempre o da escolha salva no carro, conferido por
// sha256 antes de ir pra placa.
//
// Ajustes da injeção (tune): a base aprovada pelo admin (fw.py tune enviar)
// com os ajustes do dono dentro dos limites; a gravação é tuneWriter.js
// (backup no servidor antes, RAM conferida antes do burn). A calibração do
// acelerador (tpsPanel.js) é do carro: gravar a tune não a desfaz.
import { gravarFirmware } from './flasher.js';
import { api, loginUrl } from './carApi.js';
import { SpeeduinoManager } from './speeduino.js';
import { gravarTune, bytesParaB64 } from './tuneWriter.js';
import { criarPainelTps } from './tpsPanel.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let carroAtual = null; // resposta do GET cars/:id
let tuneAtual = null; // resposta do GET cars/:id/tune (null = sem tune aprovada)
let calibracaoAtual; // { tps } do car app; undefined = car app sem a rota
let gravando = false;
const painelTps = criarPainelTps({
  bloqueado: () => gravando,
  aoMudar: () => { atualizarBotaoFirmware(); atualizarBotoesTune(); },
  aoCalibrar: (tps) => { calibracaoAtual = { tps }; },
  serialOk,
});
// A porta é uma só: firmware, tune e acelerador não abrem juntos.
const ocupado = () => gravando || painelTps.ativo();

function atualizarBotaoFirmware() {
  $('btn-gravar').disabled = ocupado() || !carroAtual?.versao || !carroAtual?.variante || !serialOk();
}

function aviso(texto, ok = false) {
  const el = $('aviso');
  el.hidden = !texto;
  el.textContent = texto || '';
  el.classList.toggle('ok', ok);
}

function log(t) {
  const el = $('grv-log');
  el.hidden = false;
  el.textContent += `${t}\n`;
  el.scrollTop = el.scrollHeight;
}

const fmtData = (d) => (d ? new Date(d).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');

// ------------------------------------------------------------------ conta
async function iniciar() {
  $('btn-login').href = loginUrl();
  let me;
  try {
    me = await api('me');
  } catch (e) {
    aviso(`Não consegui falar com o servidor (${e.message}). Confira a internet e recarregue.`);
    return;
  }
  if (!me.logado) {
    $('sec-login').hidden = false;
    return;
  }
  $('conta').textContent = `${me.usuario.nome}${me.usuario.admin ? ' (admin)' : ''}`;
  desenharCarros(me.carros);
}

function desenharCarros(carros) {
  $('sec-carros').hidden = false;
  if (!carros.length) {
    $('carros').innerHTML = '<p class="dica">Nenhum carro com a injeção liberada para gravação na sua conta. Fale com o responsável pela sua injeção.</p>';
    return;
  }
  $('carros').innerHTML = carros.map((c) => `
    <button class="card carro" data-carro="${esc(c._id)}">
      <b>${esc(c.nome)}</b>${c.placa ? ` <span class="tag">${esc(c.placa)}</span>` : ''}
      <span class="dica">${c.versao ? `versão ${esc(c.versao)}` : 'sem versão publicada'}</span>
      ${c.gravado ? `<span class="dica">última gravação pelo site: ${esc(fmtData(c.gravado.em))}</span>` : ''}
    </button>`).join('');
  if (carros.length === 1) abrirCarro(carros[0]._id);
}

// ------------------------------------------------------------------ carro
async function abrirCarro(id) {
  aviso('');
  document.querySelectorAll('.card.carro').forEach((b) => b.classList.toggle('ativo', b.dataset.carro === id));
  try {
    carroAtual = await api(`cars/${id}`);
  } catch (e) {
    aviso(e.message);
    return;
  }
  desenharCarro();
  carregarTune(id);
}

function desenharCarro() {
  const c = carroAtual;
  $('sec-carro').hidden = false;
  $('carro-titulo').textContent = `${c.carro.nome}${c.carro.placa ? ` · ${c.carro.placa}` : ''}`;
  if (!c.versao) {
    $('versao').innerHTML = '<p class="dica">Ainda não há firmware publicado para este carro.</p>';
    $('opcoes').innerHTML = '';
    $('variante').textContent = '';
    atualizarBotaoFirmware();
    return;
  }
  const v = c.versao;
  $('versao').innerHTML = `<dl class="info-build">
    <dt>Versão</dt><dd class="mono">${esc(v.id)}</dd>
    <dt>Base</dt><dd>Speeduino ${esc(v.base_tag)} (${esc(v.describe)})</dd>
    ${v.placa ? `<dt>Placa da ECU</dt><dd>${esc(v.placa)}</dd>` : ''}
    ${v.pin_layout ? `<dt>Layout na tune</dt><dd class="destaque">${esc(v.pin_layout)}</dd>` : ''}
    ${v.notas ? `<dt>Notas</dt><dd>${esc(v.notas)}</dd>` : ''}
    ${v.fixas.length ? `<dt>Sempre ligado</dt><dd>${v.fixas.map((f) => esc(f.nome)).join('<br>')}</dd>` : ''}
  </dl>`;
  $('opcoes').innerHTML = c.opcoes.length ? c.opcoes.map((o) => `
    <label class="opcao${o.editavel ? '' : ' travada'}">
      <input type="checkbox" data-flag="${esc(o.flag)}" ${o.valor ? 'checked' : ''} ${o.editavel ? '' : 'disabled'}>
      <span><b>${esc(o.nome)}</b>${o.editavel ? '' : ' <span class="tag">travada</span>'}
        <span class="dica">${esc(o.descricao)}</span>
        ${o.aviso ? `<span class="alerta">${esc(o.aviso)}</span>` : ''}</span>
    </label>`).join('') : '<p class="dica">Esta versão não tem opções para escolher.</p>';
  desenharVariante();
}

function desenharVariante() {
  const c = carroAtual;
  const v = c.variante;
  if (!v) {
    $('variante').textContent = 'Essa combinação de opções não existe nesta versão.';
    atualizarBotaoFirmware();
    return;
  }
  const igual = c.gravado && c.gravado.sha256 === v.sha256 && c.gravado.releaseId === c.versao.id;
  $('variante').textContent = [
    `Firmware desta combinação: Flash ${v.uso.Flash?.split(' ')[0] || '?'}, RAM ${v.uso.RAM?.split(' ')[0] || '?'}.`,
    igual ? `É o mesmo gravado pelo site em ${fmtData(c.gravado.em)}.` : '',
  ].filter(Boolean).join(' ');
  atualizarBotaoFirmware();
}

async function mudarOpcao(input) {
  const flag = input.dataset.flag;
  input.disabled = true;
  try {
    carroAtual = await api(`cars/${carroAtual.carro._id}`, { method: 'PUT', body: { escolha: { [flag]: input.checked } } });
    aviso('');
  } catch (e) {
    input.checked = !input.checked;
    aviso(e.message);
  }
  desenharCarro();
}

// ------------------------------------------------------------------ gravar
function serialOk() {
  return 'serial' in navigator || 'usb' in navigator;
}

async function gravar() {
  const caixas = [...document.querySelectorAll('#checklist input')];
  if (!caixas.every((c) => c.checked)) {
    log('Marque os três itens antes de gravar.');
    return;
  }
  const c = carroAtual;
  if (!confirm(`Gravar o firmware ${c.versao.id} na ECU do ${c.carro.nome}?`)) return;
  gravando = true;
  atualizarBotaoFirmware();
  atualizarBotoesTune();
  painelTps.atualizar();
  caixas.forEach((x) => { x.disabled = true; });
  $('grv-log').textContent = '';
  try {
    log('baixando o firmware…');
    const h = await api(`cars/${c.carro._id}/hex`);
    if (h.sha256 !== c.variante.sha256) throw new Error('as opções mudaram em outro lugar — recarregue a página');
    document.querySelector('.grv-progresso').hidden = false;
    await gravarFirmware(h.hex, {
      sha256: h.sha256,
      log,
      onProgresso: (fase, feito, total) => {
        $('grv-barra').style.width = `${(100 * feito) / total}%`;
        $('grv-fase').textContent = `${fase} ${feito}/${total}`;
      },
    });
    try {
      await api(`cars/${c.carro._id}/flash`, { method: 'POST', body: { versao: h.versao, sha256: h.sha256 } });
      log('✓ registrado no histórico de manutenções do carro');
      aviso('Firmware gravado e conferido. Pode abrir o TunerStudio (mesmo projeto, mesma tune).', true);
    } catch (e) {
      log(`gravado, mas não consegui registrar no histórico: ${e.message}`);
    }
    carroAtual = await api(`cars/${c.carro._id}`);
    desenharCarro();
  } catch (e) {
    if (e.name === 'NotFoundError') log('nenhuma porta escolhida');
    else log(`ERRO: ${e.message}`);
  } finally {
    gravando = false;
    caixas.forEach((x) => { x.disabled = false; });
    atualizarBotaoFirmware();
    atualizarBotoesTune();
    painelTps.atualizar();
  }
}

// ------------------------------------------------------------------- tune
async function carregarTune(id) {
  try {
    const r = await api(`cars/${id}/tune`);
    if (carroAtual?.carro._id !== id) return; // trocou de carro no meio
    tuneAtual = r.tune;
    calibracaoAtual = r.calibracao;
    painelTps.abrir(carroAtual.carro, calibracaoAtual);
  } catch (e) {
    tuneAtual = null;
    calibracaoAtual = undefined;
    painelTps.esconder();
    // 404: carro sem ECU configurada. Sem status: o car app ainda sem a rota
    // (deploy do efi antes do car) — o 404 do Next vem sem CORS e o fetch
    // falha como rede; o GET do carro logo antes respondeu. Nos dois casos a
    // seção some em vez de mostrar erro.
    if (e.status === 404 || !e.status) {
      $('sec-tune').hidden = true;
      return;
    }
    $('sec-tune').hidden = false;
    $('tune-info').innerHTML = `<p class="alerta">Não consegui carregar os ajustes: ${esc(e.message)}</p>`;
    $('tune-ajustes').innerHTML = '';
    atualizarBotoesTune();
    return;
  }
  desenharTune();
}

const fmtNum = (v, a) => `${v}${a.unidade ? ` ${a.unidade}` : ''}`;

function desenharTune() {
  const t = tuneAtual;
  $('sec-tune').hidden = false;
  $('tune-estado').textContent = '';
  if (!t) {
    $('tune-info').innerHTML = '<p class="dica">Ainda não há tune aprovada para este carro.</p>';
    $('tune-ajustes').innerHTML = '';
    atualizarBotoesTune();
    return;
  }
  const g = t.gravado;
  $('tune-info').innerHTML = `<dl class="info-build">
    <dt>Tune aprovada</dt><dd>${esc(t.msq.nome)}${t.msq.gravado ? ` <span class="dica">(${esc(t.msq.gravado)})</span>` : ''}</dd>
    <dt>Firmware</dt><dd class="mono">${esc(t.assinatura)}${t.release ? ` · ${esc(t.release)}` : ''}</dd>
    <dt>Na ECU</dt><dd>${g
      ? (g.atual ? `gravada pelo site em ${esc(fmtData(g.em))}, com estes ajustes` : `última gravação pelo site em ${esc(fmtData(g.em))}, com outra base ou outros ajustes`)
      : 'ainda não gravada pelo site'}</dd>
  </dl>${t.compativel ? '' : `<p class="alerta">Não dá para gravar: ${esc(t.motivo || 'a tune não é do firmware do carro')}.</p>`}`;
  $('tune-ajustes').innerHTML = t.ajustes.length ? t.ajustes.map((a) => {
    const travado = a.min === a.max;
    return `<label class="ajuste">
      <span><b>${esc(a.nome)}</b>${travado ? ' <span class="tag">travado</span>' : ''}
        <span class="dica">${a.ajuda ? `${esc(a.ajuda)} ` : ''}De ${esc(fmtNum(a.min, a))} a ${esc(fmtNum(a.max, a))}; na tune aprovada: ${esc(fmtNum(a.base, a))}.</span></span>
      <input type="number" data-campo="${esc(a.campo)}" value="${esc(a.valor)}" min="${esc(a.min)}" max="${esc(a.max)}" step="${esc(a.passo)}" ${travado ? 'disabled' : ''}>
    </label>`;
  }).join('') : '<p class="dica">Esta tune não tem itens que você possa ajustar.</p>';
  atualizarBotoesTune();
}

function valoresDaTela() {
  const v = {};
  document.querySelectorAll('#tune-ajustes input[data-campo]').forEach((i) => { v[i.dataset.campo] = Number(i.value); });
  return v;
}

/** Campo com valor diferente do salvo no servidor. */
function camposMudados() {
  if (!tuneAtual) return [];
  const v = valoresDaTela();
  return Object.keys(v).filter((k) => v[k] !== tuneAtual.valores[k]);
}

function atualizarBotoesTune() {
  const t = tuneAtual;
  const mudou = camposMudados();
  document.querySelectorAll('#tune-ajustes .ajuste').forEach((l) => {
    l.classList.toggle('mudou', mudou.includes(l.querySelector('input').dataset.campo));
  });
  $('tune-salvar').disabled = gravando || !mudou.length;
  $('tune-gravar').disabled = ocupado() || !t || !t.compativel || mudou.length > 0 || !serialOk();
  if (mudou.length) $('tune-estado').textContent = 'Salve os ajustes antes de gravar.';
  else if ($('tune-estado').textContent === 'Salve os ajustes antes de gravar.') $('tune-estado').textContent = '';
}

async function salvarTune() {
  const id = carroAtual.carro._id;
  $('tune-salvar').disabled = true;
  try {
    tuneAtual = (await api(`cars/${id}/tune`, { method: 'PUT', body: { valores: valoresDaTela() } })).tune;
    desenharTune();
    $('tune-estado').textContent = '✓ ajustes salvos no carro. Para valer na ECU, grave.';
  } catch (e) {
    atualizarBotoesTune();
    $('tune-estado').textContent = `Não salvou: ${e.message}`;
  }
}

function logTune(t) {
  const el = $('tune-log');
  el.hidden = false;
  el.textContent += `${t}\n`;
  el.scrollTop = el.scrollHeight;
}

async function gravarAjustes() {
  const caixas = [...document.querySelectorAll('#tune-checklist input')];
  if (!caixas.every((c) => c.checked)) {
    logTune('Marque os três itens antes de gravar.');
    return;
  }
  const id = carroAtual.carro._id;
  if (!confirm(`Gravar os ajustes da injeção na ECU do ${carroAtual.carro.nome}?`)) return;
  gravando = true;
  atualizarBotoesTune();
  atualizarBotaoFirmware();
  painelTps.atualizar();
  caixas.forEach((x) => { x.disabled = true; });
  $('tune-log').textContent = '';
  let sd = null;
  try {
    // de novo do servidor: base e ajustes podem ter mudado em outra aba
    const { tune: t, calibracao } = await api(`cars/${id}/tune`);
    if (!t) throw new Error('o carro não tem mais tune aprovada');
    if (!t.compativel) throw new Error(t.motivo || 'a tune não é do firmware do carro');
    tuneAtual = t;
    sd = new SpeeduinoManager();
    await sd.connect();
    document.querySelector('.tune-progresso').hidden = false;
    const r = await gravarTune(sd, t, {
      log: logTune,
      calibracao: calibracao?.tps ?? null,
      onProgresso: (fase, feito, total) => {
        $('tune-barra').style.width = `${(100 * feito) / total}%`;
        $('tune-fase').textContent = `${fase} ${feito}/${total}`;
      },
      salvarBackup: async (pags) => (await api(`cars/${id}/tune/backup`, {
        method: 'POST',
        body: { assinatura: t.assinatura, paginas: pags.map((p) => ({ n: p.n, dados: bytesParaB64(p.dados) })) },
      })).backup,
    });
    if (r.alteradas.length || !t.gravado?.atual) {
      try {
        await api(`cars/${id}/tune/gravado`, {
          method: 'POST',
          body: { tuneId: t.id, valores: t.valores, backup: r.backup, paginas: r.alteradas },
        });
        logTune('✓ registrado no histórico de manutenções do carro');
      } catch (e) {
        logTune(`gravado, mas não consegui registrar no histórico: ${e.message}`);
      }
    }
    const calibrar = r.tps === 'base';
    aviso(`${r.alteradas.length ? 'Ajustes gravados na ECU e conferidos.' : 'A ECU já estava com estes ajustes.'}${calibrar
      ? ' Falta calibrar o acelerador: a ECU ficou sem uma calibração deste carro.' : ''}`, !calibrar);
    tuneAtual = (await api(`cars/${id}/tune`)).tune;
  } catch (e) {
    if (e.name === 'NotFoundError') logTune('nenhuma porta escolhida');
    else logTune(`ERRO: ${e.message}`);
  } finally {
    if (sd) await sd.disconnect().catch(() => {});
    gravando = false;
    caixas.forEach((x) => { x.disabled = false; });
    atualizarBotaoFirmware();
    desenharTune();
    painelTps.atualizar();
  }
}

// ---------------------------------------------------------------- eventos
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-carro]');
  if (b && !ocupado()) abrirCarro(b.dataset.carro);
  else if (b && painelTps.ativo()) aviso('Desconecte a ECU em "Calibrar acelerador" antes de trocar de carro.');
});
document.addEventListener('change', (ev) => {
  if (ev.target.matches('#opcoes input[data-flag]')) mudarOpcao(ev.target);
});
document.addEventListener('input', (ev) => {
  if (ev.target.matches('#tune-ajustes input[data-campo]')) atualizarBotoesTune();
});
$('btn-gravar').addEventListener('click', gravar);
$('tune-salvar').addEventListener('click', salvarTune);
$('tune-gravar').addEventListener('click', gravarAjustes);
window.addEventListener('beforeunload', (ev) => {
  if (gravando || painelTps.ocupado()) { ev.preventDefault(); ev.returnValue = ''; }
});

if (!serialOk()) {
  aviso('Este navegador não fala com a USB. Use o Chrome ou o Edge no computador.');
}
iniciar();
