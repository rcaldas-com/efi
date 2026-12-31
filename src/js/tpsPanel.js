// Seção "Calibrar acelerador" do gravar.html: conecta na ECU, mostra o sinal
// ao vivo, captura o pedal solto e no fundo, grava os dois limites na ECU
// (tuneWriter.js), registra no car app e confere 0% e 100% no pedal.
import { SpeeduinoManager, EXPECTED_SIGNATURE } from './speeduino.js';
import { gravarCalibracaoTps, bytesParaB64 } from './tuneWriter.js';
import { TPS_PAGINA, avaliar, capturar, erroMotor, lerTps, volts } from './tpsCalib.js';
import { api } from './carApi.js';

const $ = (id) => document.getElementById(id);
const VIVO_MS = 100;
const FALHAS_MAX = 10; // leituras seguidas sem resposta = ECU caiu
const SEGUIDAS = 3; // leituras seguidas em 0% ou 100% pra valer na conferência

const pct = (v) => `${String(v).replace('.', ',')}%`;
const data = (d) => new Date(d).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

/**
 * bloqueado(): outra gravação em andamento na página. aoMudar(): a seção
 * começou ou parou de usar a porta. aoCalibrar(calibracao): salva no carro.
 */
export function criarPainelTps({ bloqueado, aoMudar, aoCalibrar, serialOk }) {
  let carro = null;
  let salva = null; // calibração no car app
  let sd = null;
  let ocupado = false; // conectando, capturando ou gravando
  let naEcu = null; // { min, max } lidos da ECU
  let vivo = null; // última leitura
  let medida = { fechado: null, aberto: null };
  let conferir = null; // { solto, fundo } depois de gravar: leituras seguidas
  let pendente = null; // registro que o car app não confirmou

  // A serial é uma só: leitura ao vivo, captura e gravação em fila.
  let fila = Promise.resolve();
  const naFila = (fn) => {
    const r = fila.then(fn);
    fila = r.catch(() => {});
    return r;
  };

  function log(t) {
    const el = $('tps-log');
    el.hidden = false;
    el.textContent += `${t}\n`;
    el.scrollTop = el.scrollHeight;
  }

  function desenharVivo() {
    $('tps-adc').textContent = vivo?.tpsADC != null ? `${vivo.tpsADC} (${volts(vivo.tpsADC)})` : '…';
    $('tps-pct').textContent = vivo?.tpsPct != null ? pct(vivo.tpsPct) : '…';
    $('tps-ecu').textContent = naEcu ? `solto até ${naEcu.min}, fundo a partir de ${naEcu.max}` : '…';
    const motor = vivo?.rpm > 0 ? erroMotor(vivo) : '';
    $('tps-motor').hidden = !motor;
    $('tps-motor').textContent = motor ? `Não dá para calibrar: ${motor}.` : '';
    if (!conferir) return;
    const linha = (ok, alvo, agora) => (ok ? `✓ ${alvo}` : `esperando ${alvo} (agora ${agora})`);
    const agora = vivo?.tpsPct != null ? pct(vivo.tpsPct) : '…';
    const solto = conferir.solto >= SEGUIDAS;
    const fundo = conferir.fundo >= SEGUIDAS;
    $('tps-conf-solto').textContent = linha(solto, '0%', agora);
    $('tps-conf-fundo').textContent = solto ? linha(fundo, '100%', agora) : '';
    $('tps-conf-fim').textContent = solto && fundo
      ? '✓ Acelerador calibrado e conferido.'
      : 'Se não chegar nesse valor com o pedal todo solto ou todo no fundo, capture e grave de novo.';
  }

  function desenhar() {
    const on = !!sd;
    const livre = on && !ocupado && !(vivo?.rpm > 0);
    $('tps-salva').innerHTML = salva
      ? `<p class="dica">Calibrado pelo site em ${data(salva.em)}: solto ${salva.fechado}, no fundo ${salva.aberto}.</p>`
      : '<p class="alerta">Acelerador ainda não calibrado. Mesmo que o TPS pareça certo no painel, os valores podem ser os de outro carro.</p>';
    $('tps-ts').hidden = !salva;
    $('tps-conectar').hidden = on;
    $('tps-conectar').disabled = ocupado || bloqueado() || !serialOk();
    $('tps-desconectar').hidden = !on;
    $('tps-desconectar').disabled = ocupado;
    $('tps-vivo').hidden = !on;
    $('tps-passos').hidden = !on;
    document.querySelectorAll('#tps-checklist input').forEach((x) => { x.disabled = on || ocupado; });

    const { fechado, aberto } = medida;
    $('tps-val-fechado').textContent = fechado != null ? `${fechado} (${volts(fechado)})` : '';
    $('tps-val-aberto').textContent = aberto != null ? `${aberto} (${volts(aberto)})` : '';
    $('tps-cap-fechado').disabled = !livre;
    $('tps-cap-aberto').disabled = !livre || fechado == null;
    const r = fechado != null && aberto != null ? avaliar(fechado, aberto) : null;
    $('tps-gravar').disabled = !livre || !r || !!r.erro;
    $('tps-resultado').textContent = !r ? '' : r.erro ? `Não dá para gravar: ${r.erro}.` : `Vai gravar: solto até ${r.min}, fundo a partir de ${r.max}.`;
    $('tps-resultado').className = r?.erro ? 'alerta' : 'dica';
    $('tps-avisos').innerHTML = (r?.avisos ?? []).map((a) => `<p class="alerta">${a}</p>`).join('');
    $('tps-conferir').hidden = !conferir;
    $('tps-registrar').hidden = !pendente;
    $('tps-registrar').disabled = ocupado;
    desenharVivo();
  }

  /** Uma tarefa por vez; o erro vai pro registro da seção. */
  async function tarefa(fn) {
    if (ocupado) return;
    ocupado = true;
    desenhar();
    aoMudar();
    try {
      await fn();
    } catch (e) {
      log(e.name === 'NotFoundError' ? 'nenhuma porta escolhida' : `ERRO: ${e.message}`);
    } finally {
      ocupado = false;
      desenhar();
      aoMudar();
    }
  }

  async function desligar() {
    const s = sd;
    sd = null;
    vivo = null;
    naEcu = null;
    medida = { fechado: null, aberto: null };
    conferir = null;
    if (s) await s.disconnect().catch(() => {});
  }

  async function lacoVivo(s) {
    let falhas = 0;
    while (sd === s) {
      const d = await naFila(() => (sd === s ? s.readOutputChannels() : null)).catch(() => null);
      if (sd !== s) return;
      if (d?.rpm == null) {
        if (++falhas >= FALHAS_MAX && !ocupado) {
          log('ERRO: a ECU parou de responder — confira o cabo e conecte de novo');
          await desligar();
          desenhar();
          aoMudar();
          return;
        }
      } else {
        falhas = 0;
        const motorMudou = (vivo?.rpm > 0) !== (d.rpm > 0);
        vivo = d;
        if (conferir) {
          if (conferir.solto < SEGUIDAS) conferir.solto = d.tpsPct === 0 ? conferir.solto + 1 : 0;
          else if (conferir.fundo < SEGUIDAS) conferir.fundo = d.tpsPct === 100 ? conferir.fundo + 1 : 0;
        }
        if (motorMudou) desenhar(); else desenharVivo();
      }
      await new Promise((r) => setTimeout(r, VIVO_MS));
    }
  }

  async function conectar() {
    $('tps-log').textContent = '';
    if (![...document.querySelectorAll('#tps-checklist input')].every((x) => x.checked)) {
      log('Marque os três itens antes de conectar.');
      return;
    }
    const s = new SpeeduinoManager();
    try {
      await s.connect();
      const assinatura = await s.readSignature();
      if (!assinatura) throw new Error('a ECU não respondeu (TunerStudio aberto na mesma porta?)');
      if (assinatura !== EXPECTED_SIGNATURE) throw new Error(`o firmware da ECU é "${assinatura}" e este site só calibra o "${EXPECTED_SIGNATURE}"`);
      const d = await s.readOutputChannels();
      const erro = erroMotor(d);
      if (erro) throw new Error(erro);
      naEcu = lerTps(await s.readPage(TPS_PAGINA, 128));
      vivo = d;
    } catch (e) {
      await s.disconnect().catch(() => {});
      throw e;
    }
    sd = s;
    log(`✓ ${EXPECTED_SIGNATURE}, motor parado`);
    lacoVivo(s);
  }

  async function capturarPedal(qual) {
    const s = sd;
    const v = await naFila(() => capturar(() => s.readOutputChannels()));
    // Capturou o pedal solto de novo: a medida do fundo era de outra tentativa.
    medida = qual === 'fechado' ? { fechado: v, aberto: null } : { ...medida, aberto: v };
    conferir = null;
    log(`pedal ${qual === 'fechado' ? 'solto' : 'no fundo'}: ${v} (${volts(v)})`);
  }

  async function registrar(corpo) {
    pendente = { id: carro._id, corpo };
    try {
      const r = await api(`cars/${carro._id}/calibracao/tps`, { method: 'POST', body: corpo });
      pendente = null;
      salva = r.calibracao?.tps ?? salva;
      aoCalibrar(salva);
      log('✓ calibração salva no carro e registrada nas manutenções');
    } catch (e) {
      log(`gravado na ECU, mas não consegui registrar no carro: ${e.message}. Toque em "Registrar de novo"`);
    }
  }

  async function gravar() {
    if (!confirm(`Gravar a calibração do acelerador na ECU do ${carro.nome}?`)) return;
    const { fechado, aberto } = medida;
    document.querySelector('.tps-progresso').hidden = false;
    const r = await naFila(() => gravarCalibracaoTps(sd, { fechado, aberto }, {
      log,
      onProgresso: (fase, feito, total) => {
        $('tps-barra').style.width = `${(100 * feito) / total}%`;
        $('tps-fase').textContent = `${fase} ${feito}/${total}`;
      },
      salvarBackup: async (pags) => (await api(`cars/${carro._id}/tune/backup`, {
        method: 'POST',
        body: {
          motivo: 'tps',
          assinatura: EXPECTED_SIGNATURE,
          paginas: pags.map((p) => ({ n: p.n, dados: bytesParaB64(p.dados) })),
        },
      })).backup,
    }));
    naEcu = { min: r.min, max: r.max };
    conferir = { solto: 0, fundo: 0 };
    await registrar({ min: r.min, max: r.max, fechado, aberto, antes: r.antes, backup: r.backup });
  }

  $('tps-conectar').addEventListener('click', () => { if (!bloqueado()) tarefa(conectar); });
  $('tps-desconectar').addEventListener('click', () => tarefa(async () => { await desligar(); log('desconectado'); }));
  $('tps-cap-fechado').addEventListener('click', () => tarefa(() => capturarPedal('fechado')));
  $('tps-cap-aberto').addEventListener('click', () => tarefa(() => capturarPedal('aberto')));
  $('tps-gravar').addEventListener('click', () => tarefa(gravar));
  $('tps-registrar').addEventListener('click', () => tarefa(() => registrar(pendente.corpo)));

  return {
    /** calibracao: resposta do car app ({ tps } ou undefined = car app sem a
     * rota ainda: a seção some). */
    abrir(c, calibracao) {
      if (pendente && pendente.id !== c._id) pendente = null;
      carro = c;
      salva = calibracao?.tps ?? null;
      $('sec-tps').hidden = calibracao === undefined;
      $('tps-log').textContent = '';
      $('tps-log').hidden = true;
      document.querySelector('.tps-progresso').hidden = true;
      desenhar();
    },
    esconder() { $('sec-tps').hidden = true; },
    atualizar: desenhar,
    /** Está com a porta aberta (ou abrindo)? */
    ativo: () => !!sd || ocupado,
    /** Gravando ou capturando: fechar a página agora é ruim. */
    ocupado: () => ocupado,
  };
}
