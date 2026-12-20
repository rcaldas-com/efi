// Worker que grava o log do celular no armazenamento privado do site (OPFS)
// com createSyncAccessHandle: acrescenta no fim do arquivo e dá flush a cada
// pedaço, então o que já foi escrito sobrevive à aba morrer. É o único jeito
// de escrever em arquivo que o Chrome do Android tem (createWritable não
// existe lá — por isso o log de 12/2026 ficou com 0 bytes) e só existe em
// worker. Mensagens: {id, op:'open', dir, name} | {id, op:'append', text} |
// {id, op:'close'}; resposta {id, ok, size?, error?} (size = tamanho do
// arquivo depois do open/append, pro diagnóstico de arquivo que encolheu).
let access = null;
const encoder = new TextEncoder();

self.onmessage = async ({ data }) => {
  const { id, op } = data;
  try {
    if (op === 'open') {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(data.dir, { create: true });
      const file = await dir.getFileHandle(data.name, { create: true });
      access = await file.createSyncAccessHandle();
    } else if (op === 'append') {
      access.write(encoder.encode(data.text), { at: access.getSize() });
      access.flush();
    } else if (op === 'close') {
      if (access) { access.flush(); access.close(); }
      access = null;
    }
    self.postMessage({ id, ok: true, size: access ? access.getSize() : undefined });
  } catch (e) {
    self.postMessage({ id, ok: false, error: `${e.name}: ${e.message}` });
  }
};
