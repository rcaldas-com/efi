// Porta serial por WebUSB, com a mesma cara da porta do WebSerial
// (open/readable/writable/setSignals/close) — o SerialSession usa uma ou
// outra sem saber qual é.
//
// Por que existe: no Chrome do Android o WebSerial só lista portas Bluetooth
// (USB só em alguns aparelhos, a partir do Chrome 148). O Android não prende
// o adaptador USB-serial a um driver do sistema, então o navegador consegue
// pegar o dispositivo inteiro por WebUSB — e aí o "driver" do chip tem de ser
// este arquivo. Mesmo caminho do esp-web-tools e do web-serial-polyfill do
// Google.
//
// Hoje só CDC-ACM: é o ATmega16U2 do Arduino Mega (inclusive os clones que
// copiam o 16U2). CH340, FTDI, CP210x e PL2303 têm protocolo próprio de
// configuração; ficam pra quando houver hardware pra testar (ELM327 USB
// costuma ser CH340).

const CDC_SET_LINE_CODING = 0x20;
const CDC_SET_CONTROL_LINE_STATE = 0x22;

// Chips USB-serial que não são CDC-ACM, pra dizer o nome em vez de um
// "dispositivo não suportado" genérico.
const VENDOR_CHIPS = {
  0x1a86: 'CH340',
  0x0403: 'FTDI',
  0x10c4: 'CP210x',
  0x067b: 'PL2303',
};

/** No Android o USB vai por WebUSB (o WebSerial de lá é Bluetooth). Fora
 * dele, WebSerial nativo; WebUSB só se o navegador não tiver WebSerial. */
export function useWebUsb() {
  if (!('usb' in navigator)) return false;
  if (!('serial' in navigator)) return true;
  const mobile = navigator.userAgentData?.platform === 'Android' || /Android/i.test(navigator.userAgent);
  return mobile;
}

export function serialAvailable() {
  return 'serial' in navigator || 'usb' in navigator;
}

// Bluetooth Classic SPP (HC-05/HC-06, ELM327 Bluetooth) pelo WebSerial:
// Chrome 117+ no computador, 138+ no Android (lá é justamente o que o
// WebSerial lista). O módulo precisa estar pareado antes, nas configurações
// do sistema. A velocidade da UART é a configurada no módulo; o baudRate do
// open() é ignorado no RFCOMM. UUID em minúsculas: maiúsculas fazem o
// requestPort() lançar em algumas versões.
export const SPP_UUID = '00001101-0000-1000-8000-00805f9b34fb';

export function bluetoothAvailable() {
  return 'serial' in navigator;
}

/** Porta do WebSerial que é Bluetooth (RFCOMM), não USB. */
export function isBluetoothPort(port) {
  if (!port || port instanceof UsbSerialPort) return false;
  const info = port.getInfo?.() || {};
  return info.bluetoothServiceClassId != null && info.usbVendorId == null;
}

/** Seletor só com dispositivos Bluetooth pareados que têm porta serial. */
export async function requestBluetoothPort() {
  return navigator.serial.requestPort({
    filters: [{ bluetoothServiceClassId: SPP_UUID }],
    allowedBluetoothServiceClassIds: [SPP_UUID],
  });
}

/** Abre o seletor do navegador. filters no formato do WebSerial
 * ({usbVendorId, usbProductId}); sem filtro mostra todos os dispositivos. */
export async function requestUsbSerialPort(filters) {
  const usbFilters = (filters || []).map((f) => {
    const out = {};
    if (f.usbVendorId != null) out.vendorId = f.usbVendorId;
    if (f.usbProductId != null) out.productId = f.usbProductId;
    return out;
  });
  const device = await navigator.usb.requestDevice({ filters: usbFilters });
  return new UsbSerialPort(device);
}

/** Identidade da porta pra guardar e achar de novo depois (recarga da aba,
 * cabo solto e religado) sem abrir o seletor. */
export function portIdentity(port) {
  // Bluetooth: o navegador não expõe o endereço do aparelho, então não dá
  // pra distinguir dois módulos pareados; a reconexão pega a porta
  // Bluetooth autorizada (na prática há uma só por app).
  if (isBluetoothPort(port)) return { transport: 'bt' };
  if (port instanceof UsbSerialPort) {
    const d = port.device;
    return { vendorId: d.vendorId, productId: d.productId, serialNumber: d.serialNumber || null };
  }
  const info = port?.getInfo?.() || {};
  return { vendorId: info.usbVendorId ?? null, productId: info.usbProductId ?? null, serialNumber: null };
}

function sameIdentity(a, b) {
  if (!a || !b || a.vendorId !== b.vendorId || a.productId !== b.productId) return false;
  return !a.serialNumber || !b.serialNumber || a.serialNumber === b.serialNumber;
}

/** Porta já autorizada antes (getDevices/getPorts não precisam de toque do
 * usuário) que bate com a identidade guardada, ou null. */
export async function findGrantedPort(identity) {
  if (!identity) return null;
  if (identity.transport === 'bt') {
    if (!bluetoothAvailable()) return null;
    const ports = await navigator.serial.getPorts();
    return ports.find((p) => isBluetoothPort(p)) || null;
  }
  if (useWebUsb()) {
    const devices = await navigator.usb.getDevices();
    const device = devices.find((d) => matchesIdentity(identity, d));
    return device ? new UsbSerialPort(device) : null;
  }
  if (!('serial' in navigator)) return null;
  const ports = await navigator.serial.getPorts();
  return ports.find((p) => sameIdentity(identity, portIdentity(p))) || null;
}

/** Mesmo dispositivo? (eventos connect/disconnect do navegador trazem o
 * USBDevice ou a SerialPort, não a nossa porta). */
export function matchesIdentity(identity, deviceOrPort) {
  if (!identity || !deviceOrPort) return false;
  if (identity.transport === 'bt') return isBluetoothPort(deviceOrPort);
  if ('vendorId' in deviceOrPort) {
    return sameIdentity(identity, {
      vendorId: deviceOrPort.vendorId, productId: deviceOrPort.productId,
      serialNumber: deviceOrPort.serialNumber || null,
    });
  }
  return sameIdentity(identity, portIdentity(deviceOrPort));
}

export class UsbSerialPort {
  constructor(device) {
    this.device = device;
    this.readable = null;
    this.writable = null;
    this._control = null; // número da interface de controle (CDC)
    this._data = null; // número da interface de dados
    this._in = null; // endpoint bulk IN
    this._out = null; // endpoint bulk OUT
    this._signals = { dataTerminalReady: false, requestToSend: false };
    this._closing = false;
  }

  getInfo() {
    return { usbVendorId: this.device.vendorId, usbProductId: this.device.productId };
  }

  async open({ baudRate, dataBits = 8, stopBits = 1, parity = 'none' }) {
    const d = this.device;
    // Reabrir o mesmo objeto (reconexão) tem de começar do zero.
    this._control = this._data = this._in = this._out = null;
    this._closing = false;
    if (d.opened) await d.close().catch(() => {});
    await d.open();
    if (d.configuration === null) await d.selectConfiguration(1);

    for (const iface of d.configuration.interfaces) {
      const alt = iface.alternates[0];
      if (alt.interfaceClass === 0x02 && this._control === null) this._control = iface.interfaceNumber;
      if (alt.interfaceClass === 0x0a && this._data === null) {
        this._data = iface.interfaceNumber;
        for (const ep of alt.endpoints) {
          if (ep.type !== 'bulk') continue;
          if (ep.direction === 'in') this._in = ep;
          else this._out = ep;
        }
      }
    }
    if (this._data === null || !this._in || !this._out) {
      const chip = VENDOR_CHIPS[d.vendorId];
      await d.close().catch(() => {});
      throw new Error(chip
        ? `Adaptador ${chip}: ainda não suportado pelo navegador do celular (só Arduino com 16U2 por enquanto)`
        : 'Dispositivo USB não é uma porta serial CDC-ACM');
    }
    // A de controle recebe os comandos de linha; alguns aparelhos só aceitam
    // as requisições de classe com ela reivindicada.
    const control = this._control ?? this._data;
    if (control !== this._data) await d.claimInterface(control);
    await d.claimInterface(this._data);
    this._control = control;

    const coding = new DataView(new ArrayBuffer(7));
    coding.setUint32(0, baudRate, true);
    coding.setUint8(4, stopBits === 2 ? 2 : 0);
    coding.setUint8(5, { none: 0, odd: 1, even: 2 }[parity] ?? 0);
    coding.setUint8(6, dataBits);
    await this._classOut(CDC_SET_LINE_CODING, 0, coding.buffer);

    // O WebSerial nativo liga DTR e RTS ao abrir; o Mega reseta nessa
    // borda (o speeduino.js já espera o boot por causa disso). Mesmo
    // comportamento aqui, pra Speeduino não depender de qual porta é.
    await this.setSignals({ dataTerminalReady: true, requestToSend: true });

    const packet = this._in.packetSize || 64;
    this.readable = new ReadableStream({
      pull: async (controller) => {
        // Pacote vazio (ZLP) não vira chunk: devolver o pull sem enfileirar
        // nada deixaria a leitura pendente pra sempre.
        for (;;) {
          if (this._closing) return;
          let result;
          try {
            result = await d.transferIn(this._in.endpointNumber, packet * 8);
          } catch (e) {
            if (this._closing) return;
            controller.error(e);
            return;
          }
          if (result.status === 'stall') {
            await d.clearHalt('in', this._in.endpointNumber).catch(() => {});
            continue;
          }
          const len = result.data?.byteLength ?? 0;
          if (len > 0) {
            controller.enqueue(new Uint8Array(result.data.buffer, result.data.byteOffset, len).slice());
            return;
          }
        }
      },
      cancel: () => { this._closing = true; },
    });
    this.writable = new WritableStream({
      write: async (chunk) => {
        const result = await d.transferOut(this._out.endpointNumber, chunk);
        if (result.status === 'stall') {
          await d.clearHalt('out', this._out.endpointNumber).catch(() => {});
          throw new Error('escrita USB travou (stall)');
        }
      },
    });
  }

  async setSignals({ dataTerminalReady, requestToSend }) {
    if (dataTerminalReady !== undefined) this._signals.dataTerminalReady = dataTerminalReady;
    if (requestToSend !== undefined) this._signals.requestToSend = requestToSend;
    const value = (this._signals.dataTerminalReady ? 1 : 0) | (this._signals.requestToSend ? 2 : 0);
    await this._classOut(CDC_SET_CONTROL_LINE_STATE, value);
  }

  async close() {
    this._closing = true;
    // Fechar o dispositivo derruba o transferIn pendente (não dá pra
    // cancelar uma transferência WebUSB de outro jeito).
    try { await this.device.releaseInterface(this._data); } catch {}
    if (this._control !== this._data) {
      try { await this.device.releaseInterface(this._control); } catch {}
    }
    try { await this.device.close(); } catch {}
    this.readable = null;
    this.writable = null;
  }

  _classOut(request, value, data) {
    const setup = { requestType: 'class', recipient: 'interface', request, value, index: this._control };
    return data === undefined
      ? this.device.controlTransferOut(setup)
      : this.device.controlTransferOut(setup, data);
  }
}
