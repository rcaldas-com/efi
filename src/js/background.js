// Manter o app rodando em segundo plano (celular no painel, app de mapa na
// frente, tela apagada) enquanto há conexão ou log.
//
// O Chrome segura timers de aba escondida (1 por segundo, depois 1 por
// minuto) e no Android congela a aba e deixa a CPU dormir com a tela
// apagada — poll, log e consumo param. Página tocando áudio é exceção às
// duas coisas: conta como "audível" (sem throttling, sem congelar) e a saída
// de áudio ativa segura a CPU acordada. Então, enquanto precisa, toca um tom
// de 30 Hz a −60 dBFS pelo Web Audio: inaudível, mas acima do limiar de
// silêncio do Chrome (~−72 dBFS; silêncio puro não conta). Web Audio e não
// <audio>: o <audio> pega o foco de áudio do Android e pausaria a música do
// usuário; o Web Audio só mistura.
//
// Experimental: o comportamento com a tela apagada varia por aparelho e
// versão do Chrome. Se a central do carro troca de fonte pro áudio Bluetooth
// do celular por causa disso, desligue nas Configurações.
const FREQ_HZ = 30;
const GAIN = 0.001; // −60 dBFS

export class BackgroundKeeper {
  constructor() {
    this.ctx = null;
    this.osc = null;
    this.wanted = false;
    this.enabled = true;
  }

  get supported() {
    return typeof window !== 'undefined' && ('AudioContext' in window || 'webkitAudioContext' in window);
  }

  /** Estado legível pra tela de configurações. */
  get state() {
    if (!this.supported) return 'sem suporte neste navegador';
    if (!this.enabled) return 'desligado';
    if (!this.wanted) return 'parado (sem conexão nem log)';
    if (!this.ctx || this.ctx.state !== 'running') return 'esperando um toque na tela';
    return 'ativo';
  }

  /** O navegador só deixa o áudio começar dentro de um toque do usuário:
   * chamar em todo toque (é barato quando já está rodando). */
  unlock() {
    if (!this.enabled || !this.wanted || !this.supported) return;
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx({ latencyHint: 'playback' });
      const gain = this.ctx.createGain();
      gain.gain.value = GAIN;
      this.osc = this.ctx.createOscillator();
      this.osc.frequency.value = FREQ_HZ;
      this.osc.connect(gain).connect(this.ctx.destination);
      this.osc.start();
    }
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
  }

  /** Liga quando há algo pra manter vivo; desliga (suspende o áudio,
   * economiza bateria e solta a saída) quando não há. */
  set(wanted) {
    this.wanted = wanted;
    if (wanted && this.enabled) this.unlock();
    else if (this.ctx && this.ctx.state === 'running') this.ctx.suspend().catch(() => {});
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    this.set(this.wanted);
  }
}
