# efi — painel, lambda e log da Speeduino/OBD2 no navegador

`efi.rcaldas.com`. App web estático (HTML/CSS/JS puro, ES modules, sem
bundler nem framework) servido por nginx. Toda a conversa com o hardware
acontece **no navegador** (WebSerial no computador, WebUSB no celular); o
servidor só entrega arquivos e nunca vê USB nem dado do carro.

Repo `rcaldas-com/efi` (público), submódulo `efi/` da stack `rcaldas`
(`rcaldas-com/dev`). Até 12/2026 era a pasta `web/` do repo
`rcaldas-com/obd2` (histórico preservado no split). O obd2 continua com o
resto: o app Android da multimídia (`lambda_android`), o firmware da
Speeduino (`firmware/`: fw.py, builds, inventário) e o filtro de log
(`filter_log/ve_filter.py`). **Leia o `CLAUDE.md` do obd2** para o carro, as
duas ECUs, o protocolo, as colunas do log e os porquês de cada tela: este
app é porte daquele.

## Dev e produção

- **Dev:** serviço `efi` no `docker-compose.yml` da stack (`nginx:alpine`
  com `src/` montado e `nginx.dev.conf`), em `http://localhost:8420`. Precisa
  de contexto seguro para WebSerial/WebUSB: `localhost` conta, IP da rede
  não. O service worker não é registrado em `localhost` (o cache dele
  mostraria a versão anterior a cada edição).
- **Backend da tela de firmware** só em dev: serviço `efi-fw` da stack,
  `obd2/firmware/server.py` em `/api/fw/`, aceito só da própria máquina.
- **Produção:** `Dockerfile` (nginx com `nginx.conf`, sem `/api/fw/` e
  **sem** os arquivos da tela de firmware — o `app.js` esconde o link quando
  `firmware.html` não existe). Pipeline normal do Monitor: push no `main`
  → build → promover.
- Testes: `node --test` (Node 22+, sem dependências).
- **`/api/health`** (contrato em `dev/HEALTH.md`): `location` fixo nos dois
  `nginx*.conf`, 200 `{"status":"ok"}` com `no-store`.
- **Prévia de link (Open Graph):** metatags no `index.html` com URL
  absoluta de `efi.rcaldas.com`; a imagem `src/img/og.png` (1200×630) é o
  painel de verdade com dados de demonstração, gerada por `tools/og.mjs`
  (Puppeteer, comando no cabeçalho). Regerar quando o painel mudar de cara.

## Celular (Android): WebUSB, log e tela

O Chrome do Android tem WebSerial, mas só lista portas **Bluetooth**
(USB nativo só a partir do Chrome 148 e em poucos aparelhos). Por isso:

- **`usbSerial.js`**: porta serial por WebUSB com a mesma interface da do
  WebSerial (`open`/`readable`/`writable`/`setSignals`/`close`); o
  `SerialSession` escolhe uma ou outra (`useWebUsb()`: Android → WebUSB) e
  o resto do app não sabe a diferença. **Só CDC-ACM** (ATmega16U2 do Mega,
  inclusive clones com 16U2). CH340/FTDI/CP210x/PL2303 dão erro com o nome
  do chip; o CH340 é o próximo (ELM327 USB costuma ser CH340), quando houver
  hardware pra testar. Ao abrir, liga DTR+RTS como o WebSerial nativo — o
  Mega reseta nessa borda e o `speeduino.js` já espera o boot.
- **Bluetooth (12/2026)**: botão próprio por dispositivo. Bluetooth Classic
  SPP pelo WebSerial (`requestBluetoothPort`, UUID SPP em minúsculas),
  no computador (Chrome 117+) e no Android (138+), onde a USB continua por
  WebUSB. Serve o HC-05/HC-06 da Speeduino e ELM327 Bluetooth. Aparelho
  pareado antes no sistema; a velocidade é a da UART do módulo (115200 pra
  Speeduino). A identidade guardada é só `{transport:'bt'}` (o navegador
  não dá o endereço), e a reconexão pega a porta Bluetooth autorizada. Sem
  DTR não há reset do Mega, então não espera os 2s do boot. **Na placa
  v0.4.4d o slot do HC-05 é a Serial0** (TXD→D0, RXD←D1 por divisor,
  KEY/EN no D3): divide a serial com a USB, um ou outro. Há relato de
  Chrome 155+ que deixou de listar portas Bluetooth em alguns celulares
  — ainda não testado em aparelho.
- **Log**: sem `showSaveFilePicker` no Android, o `.msl` vai pro
  armazenamento privado do site (OPFS), acrescentado a cada 1s (a aba pode
  morrer no meio), e é baixado ao parar. Os logs ficam listados em
  Configurações (Baixar/Apagar) até serem apagados. A escrita é pelo
  `logWorker.js` com `createSyncAccessHandle` (append + flush): o Chrome do
  Android **não tem `createWritable`** no OPFS — até 12/2026 o log caía pra
  memória e deixava um arquivo de 0 bytes. Reservas: `createWritable`
  (computador, sempre com `keepExistingData`), depois memória (com aviso
  na tela). O cabeçalho é gravado na hora (arquivo nunca fica vazio).
  Baixar copia pra memória antes (blob ligado ao OPFS não é garantido no
  download do Android).
- **Android fechou o app** (volta com a tela do Chrome e a página abre do
  zero): o log continua **no mesmo arquivo** assim que a página abre, sem
  esperar a Speeduino — o Time segue do início original, a parada vira um
  salto. `efi.logActive` no localStorage guarda nome, início, se tem
  Lambda2, tamanho gravado e hora, atualizado a cada flush; na reabertura,
  arquivo menor que o já gravado gera aviso (diagnóstico do log de 0 bytes
  que apareceu em 12/2026, causa ainda não confirmada). `freeze`/`pagehide`
  gravam log e consumo antes de o Chrome congelar ou descartar a página.
  A retomada é `MslLogger.continueFile` — a 1ª versão chamava `resume` e
  substituiu o `resume()` da pausa (dois métodos com o mesmo nome na
  classe: vale o último): despausar quebrava. O contador da tela não conta
  as pausas (`elapsedMs`); o Time do arquivo conta.
  Na retomada o worker tenta abrir o arquivo 4× (a trava da página morta
  pode demorar a soltar) e, caindo pra memória, **não apaga** o arquivo
  (a reserva apagava "arquivo vazio" — na retomada era o log gravado).
  Toda chamada ao worker tem limite de 6s e `onerror` (worker que não
  carregava deixava a retomada pendurada: log parado, sem aviso); falha de
  gravação volta pra fila, aparece na tela e, depois de 3, troca o worker.
- **Diagnóstico** (`diag.js`, cartão no menu): registro no localStorage
  (300 eventos, repetição conta ×n) de abertura da página (com
  `document.wasDiscarded`), ida/volta do app, freeze/pagehide, reconexões
  com o motivo da falha, abrir/retomar/gravar log. Sobrevive ao Android
  fechar o app; "Copiar" leva versão + navegador. Foi criado depois de um
  caso de 12/2026 (Maps na frente, Chrome recarregou: Speeduino não voltou,
  log parado com arquivo de 0 b) que o código sozinho não explicou.
- **Tela sempre ligada** (Wake Lock) enquanto houver conexão ou log: com a
  tela apagada o navegador suspende a aba e para poll e log. Só funciona com
  o app na frente.
- **Segundo plano** (`background.js`, opção nas Configurações, ligada por
  padrão): enquanto houver conexão ou log, toca pelo Web Audio um tom de
  30 Hz a −60 dBFS — inaudível, mas acima do limiar de silêncio do Chrome,
  então a página conta como "tocando áudio": sem throttling de timer, sem
  congelar, saída de áudio segurando a CPU. Web Audio e não `<audio>` pra
  não tomar o foco de áudio (pausaria a música). O áudio só começa num
  toque (todo `pointerdown` destrava). **Experimental, não confirmado em
  aparelho**: ao voltar pro app com log gravando, um aviso mostra quantas
  linhas entraram enquanto estava atrás (% de ~10/s) — é o teste. Se não
  bastar com a tela apagada, o próximo passo seria `<audio>` com Media
  Session (notificação/serviço em primeiro plano do Chrome, mas pega o foco
  de áudio) ou app nativo (lambda_android já segue em segundo plano).
- **Voltar do Android** (PWA instalado): sem entrada no histórico o voltar
  fecha o app. Enquanto houver Configurações aberta, tela alternada ou log
  gravando, fica uma entrada extra (`syncBack`); o `popstate` fecha o menu,
  volta pra tela anterior ou, gravando, avisa e só sai num 2º voltar em 3s.
  A entrada é criada dentro de toque (o Chrome pula no voltar entrada sem
  interação).
- **PWA** (`manifest.webmanifest`, `sw.js`): instala e abre sem internet.
  Cache stale-while-revalidate: depois de um deploy, a 1ª abertura ainda é a
  versão anterior. Arquivo novo que precisa abrir offline desde a primeira
  vez entra na lista `SHELL` do `sw.js`.

## Arquivos (porte do lambda_android)

- `serial.js` — porte de `UsbSerialSession`, com uma diferença deliberada:
  um único loop de leitura (`_pump`) por trás de um buffer de bytes, em vez
  de repetir `reader.read()` a cada timeout (uma leitura abandonada roubaria
  o próximo pedaço de dado — o WebSerial não tem `read(buf, timeoutMs)`).
  Serve o texto do ELM327 (`readUntil`) e o binário da Speeduino.
- `deviceLink.js` — mantém cada conexão viva sozinha: guarda o dispositivo
  escolhido (localStorage) e reabre o mesmo sem seletor
  (`getDevices`/`getPorts`) ao recarregar a aba, ao voltar pro app com a
  leitura morta, após ~4s de leituras falhas ou quando o cabo volta. Só o
  Desconectar manual esquece. Na reconexão, abrir+inicializar tem limite de
  15s e fechar de 3s (antes um open pendurado prendia o "Reconectando…" pra
  sempre); o status mostra o motivo da falha e, na USB, depois de 5
  tentativas sugere tirar e pôr o cabo. Log ativo quando a aba morreu recomeça num
  arquivo novo ao reconectar (celular).
- `elm327.js` / `speeduino.js` — porte de `Elm327Manager`/`SpeeduinoManager`,
  mesmos offsets, escalas e CRC32 da Speeduino.
- **OBD2 de qualquer carro (12/2026)**: ao conectar, `detect()` lê os
  bitmaps de PIDs suportados (0100/0120/0140/0160) e o protocolo; a sonda é
  a melhor que o carro tem (`pickO2Sensors`: wideband por corrente 0x34+,
  a do Omega 3.6, com a conversão do Android; wideband por tensão 0x24+;
  ou sonda comum 0x14+, em volts — o Citroën C3 de um amigo). `OBD_PIDS`
  tem os PIDs padrão com os **nomes de campo da Speeduino**. O
  `obdPoller.js` é um modo só, qualquer tela, gravando ou não: wideband em
  toda volta + o PID mais atrasado pro intervalo dele (rotação 150 ms,
  temperatura 2 s, baro 10 s); PID que não responde 8× sai. **Sonda comum
  entra no rodízio sem prioridade** (400 ms, como STFT/carga): só diz
  rico/pobre e em toda volta tomava metade do link — no C3 pelo Bluetooth a
  rotação caiu de ~1,2 s (versão de antes, que no painel lia só 5 PIDs e
  nenhuma sonda) pra ~2 s; no rodízio volta a ~1,3 s, sonda ~2 s, água
  ~7 s (simulação com 230 ms por pedido). O último valor de
  cada PID vale até a próxima leitura dele enquanto as voltas fecham (link
  vivo); volta parada por max(2 s, 3× a duração normal) zera tudo. Antes
  vencia por idade (max(1,5 s, 3× o intervalo desejado)) e, no Bluetooth
  com o C3 (~230 ms por pedido, água relida a cada ~20 s), o painel piscava
  e o log saía com buracos (12/2026). Antes eram
  dois modos (só wideband na tela de lambda/gravando; só RPM/temp no
  painel): o log do C3 saía só com cabeçalho e o painel parava ao gravar.
  Custo: a sonda cai de ~10 Hz pra ~6–7 Hz na USB. O menu mostra
  protocolo, tipo de sonda, **ms por pedido** e PIDs do carro (`#obd-info`,
  diagnóstico; 20 s depois de conectar vai pro registro).
- **Sinais lidos** (menu, bloco do ELM327, 12/2026): lista o que o carro
  tem (`ObdPoller.available()`); só o marcado é lido, mostrado e gravado
  (`reset(selecionados)`). Escolha no localStorage por conexão
  (`efi.obd.sinais.bt` / `.usb`). USB: padrão todos. **Bluetooth: padrão os
  sinais da 1ª versão do painel** (rotação, velocidade, água, ar, sonda,
  bateria) **e no máximo 6 rápidos** (`OBD_BT_MAX`; não contam a bateria,
  ATRV do adaptador, e os lentos, `ms` ≥ 2000: água, ar, trim longo, baro,
  etanol). MAP e TPS cabem junto do padrão, mas custam: a 200 ms por pedido
  a rotação vai de ~0,5 s pra ~0,9 s (simulação). Motivo: o C3 pelo
  Bluetooth leva ~250 ms por pedido; com 12 sinais a rotação vinha a cada
  ~1,5 s (o log dele bate com a simulação), com os 6 a cada ~0,7 s. A versão de antes de 21/12 parecia fluida porque
  no painel só lia 5. Desenhar e gravar não pesam: o painel só redesenha
  quando chega dado (sem animação contínua).
- **Resposta única:** o pedido do modo 01 vai com o nº de respostas no fim
  (`010C1`) — o ELM327 devolve na 1ª resposta em vez de esperar o tempo
  limite por outra ECU. Testado ao conectar com `01001` (clone que não
  entende responde `?` e fica sem); os bitmaps de suportados continuam sem
  (podem vir de mais de uma ECU). Leitura que falha **mantém o último
  valor** (some só depois de 8 falhas seguidas, quando sai da lista): no
  C3 uma resposta atrasada apagava 1–3 sinais por um rodízio. Entre voltas
  do OBD2 a pausa é 5 ms (era 50).
- **Resposta atrasada, busca de protocolo e ignição desligada** (12/2026,
  vídeo do C3): resposta que passa dos 400 ms é esperada por mais até 3 s
  (`LATE_MS`) — pedido novo no meio interrompe o ELM327 e a resposta velha
  entrava no pedido seguinte. O `0100` da detecção espera até 10 s (busca de
  protocolo; por isso a reconexão do ELM327 tem limite de 30 s, não 15);
  com 400 ms o app às vezes ficava sem a lista de PIDs e com a sonda errada. Sem a lista, o `app.js` detecta de novo a cada 15 s. ECU
  calada inteira não tira PID da lista (a falha só conta se a ECU respondeu
  outra coisa desde a tentativa anterior dele); depois de 5 s sem resposta
  os valores dela somem, a bateria fica, e voltam quando a ECU responde.
- **Códigos de falha** (cartão do menu, 12/2026; só injeção original, pelo
  ELM327): lê confirmados (modo 03), pendentes (07) e permanentes (0A) e
  apaga (04). `dtc.js` decodifica (CAN com contagem e em pedaços; ISO/KWP em
  pares com 0000) e tem as descrições em português, no próprio app; código
  da marca só entra com fonte, e o texto diz a marca. NO DATA não é "nenhum
  código" quando o 0101 conta falhas. O ELM327 atende um pedido por vez: poll
  e falhas entram em fila (`comElm` no `app.js`), e durante a leitura ele
  espera 400 ms por linha (`_patient`; o tempo do painel cortaria a lista).
  **Zerar** relê, exige rotação 0 lida na hora e guarda a lista
  (`efi.dtc.zerados`, últimas 10) antes de mandar o 04; conexão que caiu no
  meio nunca recebe o 04 (`epoch`). Não lê o quadro congelado (modo 02).
  Testado com adaptador simulado; **ainda não num carro**.
- `dashboard.js` — porte de `DashboardView` em Canvas 2D. Leituras que
  dependem da tune só aparecem se ela tiver (lido ao conectar,
  `readConfig()`): FLEX, CONSUMO (VSS ligado, ou velocidade do GPS) e IAC (lenta por passo ou
  PWM). A ventoinha é a luz da barra inferior.
- **Cores** (padrão: verde = normal, amarelo = atenção, vermelho = limite;
  azul = frio ou, no lambda, rico): lambda em faixas absolutas dadas pelo
  usuário (`lambdaZone` no `lambdaChart.js`, painel e gráfico): verde
  0,95–1,05, azul abaixo, amarelo acima, vermelho < 0,82 ou > 1,18. Até
  01/2027 o painel coloria pela distância do alvo. MAP é sempre verde.
- **Velocidade sem VSS** (`speedSource.js`, 01/2027; só com Speeduino): a ECU
  manda 0 parado e sem fio. "Sem sinal" = VSS desligado na tune, ou VSS em 0
  por 5 s com o GPS (ou o OBD2) em 15 km/h ou mais; nesse caso o GPS só liga
  pra prova depois de 10 s somados acima de 1500 rpm sem pulso, então carro
  com sensor bom nunca pede a localização. Fica guardado (`efi.vssSemSinal`)
  e se desfaz com 1 s de VSS acima de 0. Ordem: VSS, OBD2, GPS. Vale pro
  painel ("km/h · GPS"), consumo (sem a correção da distância) e a coluna
  `Wheel Speed (kph)` do log; **não** soma no hodômetro do car app. Antes da
  1ª leitura fica o 0 da ECU; GPS que perdeu o sinal (5 s) é vazio, não 0.
  `data.speedSource` diz a fonte; o log não registra qual foi (o diagnóstico
  sim). ~1 leitura/s, com atraso. Testado com GPS simulado; **ainda não num
  celular**.
- **Consumo instantâneo** (`fuelFlowLph` em `speeduino.js`): a Speeduino não
  calcula; é o mesmo princípio do TunerStudio (duty × vazão × bicos), menos o
  tempo morto — `(PW1 − injOpen×batCorrection) × nSquirts × rpm/2 × bicos ×
  vazão`. A vazão do bico é configuração do app, em lb/h (×10,5 → cc/min;
  no TS fica no `vehicle.properties`), e é ela que a calibração ajusta (não
  precisa bater com a nominal); km/l = média da velocidade × correção da
  distância / média do L/h (~1,5s); parado mostra L/h.
- **Consumo médio e calibração** (`fuelTrip.js`): km e litros somados desde o
  último "zerar" (tanque cheio), no localStorage; intervalo > 1s entre
  leituras não soma (igual ao TS). Calibrar no posto: litros que couberam ÷
  litros que o app somou → nova vazão do bico; km/litros somados vão pro
  localStorage a cada 1s, no `freeze`/`pagehide` e ao sair da frente, com
  `navigator.storage.persist()` pedido na abertura — persiste entre
  fechadas e dias no mesmo aparelho (só soma com o app lendo a ECU); km do hodômetro do carro (bate
  com o GPS) ÷ km que o app contou → correção da distância, só do consumo (a
  velocidade exibida continua a do VSS). No painel, CONSUMO e MÉDIA ficam no
  vão entre MAP e TPS; tocar em MÉDIA pede pra zerar.
- **Hodômetro do car app** (`odometer.js`, cartão nas Configurações):
  vinculado a um carro da conta (`carApi.js`, mesma API e login do
  gravador), soma VSS × correção da distância num contador **próprio** —
  zerar a média/calibrar não mexe nele e ele não mexe no consumo. Manda o
  total desde o vínculo (`POST cars/:id/km`) a cada minuto com internet,
  ao voltar a rede e ao sair da frente (`keepalive`); o car app soma só a
  diferença, então reenviar não duplica. Offline acumula no localStorage.
  Vincular de novo começa outro vínculo do zero.
- Barra inferior = tela de dirigir: REC grava sem abrir o menu (parar pede
  confirmação); **uma bolinha só** pras conexões em uso (verde todas vivas,
  amarela alguma reconectando); luz da **ventoinha** (só Speeduino com
  controle de ventoinha na tune — o OBD2 padrão não tem; hélice de frente,
  ligada alterna duas posições das pás pra parecer girando); tensão e tempo de
  gravação empilhados. Tem de caber em 360px gravando. Menu em cartões com
  ícones; a versão (`js/version.js`) fica discreta no título do menu —
  `dev` em dev; na imagem, o `Dockerfile` grava o commit curto se o build
  passar `GIT_SHA`, senão um hash curto do conteúdo servido.
- **Painel sem Speeduino**: MAP/TPS/ponto/baro/flex/lambda saem do OBD2 se
  o carro tiver o PID (com Speeduino, vale ela); sonda comum aparece em
  volts com rico/pobre; TRIM (curto/longo) só do OBD2. Ponto/Flex/Baro só
  aparecem com a Speeduino lendo ou com o PID no OBD2.
- `lambdaChart.js` — gráfico de lambda (sondas do OBD2 ou da Speeduino),
  visível também gravando (o OBD2 não muda de modo por tela); modo `volts`
  pra sonda comum (0–1 V, linha em 0,45 V).
- `alerts.js` — `AlertManager`, só tensão baixa e água quente.
- `mslLogger.js` — `MslLogger`, mesmas colunas/ordem (nomes do TunerStudio).
  Colunas opcionais, decididas no início do log e guardadas no estado da
  retomada (estado de versão anterior = arquivo sem elas): `Lambda2` (2ª
  sonda do OBD2 lendo), `Wheel Speed (kph)`/`Gear` (VSS na tune; na dúvida,
  ECU ainda não lida, entram) e `Fuel Temp`/`GfuelTemp` (flex ligado na
  tune: temperatura da gasolina pela largura do pulso do sensor
  Continental). Sempre no fim, depois de `Advance _Current`.
  **Log só com OBD2** (Speeduino não lendo no início e OBD2 conectado):
  cabeçalho `OBD2: ELM327`, sem as colunas da Speeduino, e só as que o
  carro tem (`ObdPoller.keys()`); no fim, as só do OBD2: `STFT`, `LTFT`,
  `Engine Load`, `MAF`, `O2 Volts`, `O2 Volts 2`, `Fuel Rate`. Colunas
  comuns às duas fontes: Speeduino, senão OBD2 (Advance _Current do OBD2
  só sem Speeduino). O estado da retomada guarda `sd`/`obd`.
- `app.js` — dois loops de poll independentes (ELM327 pelo `obdPoller.js`,
  Speeduino), os dois rodando sempre, em qualquer tela; troca de tela,
  alertas, log, wake lock.
- Tela de firmware de dev: `firmware.html`, `firmware.js` (compilar,
  builds, inventário; backend local `/api/fw`). Fica fora da produção.
- **Gravador online** (`gravar.html`, `gravar.js`, em produção desde
  12/2026): o dono do carro (ou o admin) grava o firmware homologado do
  carro com as opções que o admin liberou. Login, carros, versões e .hex
  vêm da API do car app (`/api/efi`, ver o `CLAUDE.md` do car; em dev
  `localhost:8009`, em produção `car.rcaldas.com`), com
  `credentials: 'include'` (mesmo site, cookie de sessão do
  `.rcaldas.com`); sem login, manda pro `/login` do car com `callbackUrl`
  de volta. Opção liberada salva na hora (PUT); o .hex é o da escolha salva,
  conferido por sha256 antes de ir pra placa; gravou → `POST flash` vira
  manutenção do carro. A gravação em si é `flasher.js` (STK500v2 por
  `stk500v2.js`, conferência e 'S' no fim), usada também pela tela de dev.
  Traz também a seção do Bluetooth do slot (`btPanel.js`). Testado de
  ponta a ponta em dev sem placa (a gravação STK500v2 na placa já foi
  testada pela tela de dev); no Android, gravar por WebUSB ainda não.
- **Ajustes da injeção** (seção do `gravar.html`, 12/2026): a tune do carro
  é a base aprovada pelo admin (`.msq` compilado por `obd2/firmware/tune.py`,
  enviado por `fw.py tune enviar`) com os ajustes do dono — ventoinha liga,
  histerese, corte de giro e corte suave — dentro dos limites do carro
  (`GET/PUT cars/:id/tune`; o car app valida limite, passo e regras e já
  devolve as páginas finais com máscara). Mudou um valor → salvar antes de
  gravar (a gravação usa as páginas do servidor). `tuneWriter.js`: confere a
  assinatura do firmware e rpm 0, lê todas as páginas e, se algo vai mudar,
  manda backup (`POST tune/backup`, sem backup não escreve); escreve na RAM
  só os trechos que mudam (`'M'`) e lê de volta — diferença para tudo antes
  do burn (ignição desliga/liga e volta ao que era); espera o atraso de 1s
  que o firmware põe depois de escrita, manda `'b'` das páginas alteradas,
  espera o burn pendente (status4 bit 4) limpar e confere de novo. Gravou →
  `POST tune/gravado` vira manutenção. `speeduino.js` ganhou
  `readSignature`/`readPage`/`writePage`/`burnPage` (pedaços de 128 bytes).
  Testado com ECU simulada (testes e Puppeteer); **ainda não numa ECU de
  verdade**.
- **Calibrar acelerador** (seção do `gravar.html`, 12/2026): mede o ADC do
  pedal solto e no fundo (`tpsADC`, offset 74 dos canais de saída) e grava
  tpsMin = solto + 1 e tpsMax = fundo − 1 (página 1, offsets 44 e 45), pra
  dar 0% e 100% cravados. Tela em `tpsPanel.js`, regras em `tpsCalib.js`
  (captura de ~1 s com até 3 passos de variação; curso < 100 e invertido
  bloqueiam; fora da faixa do Omega só avisa), gravação em
  `gravarCalibracaoTps` (`tuneWriter.js`, mesma sequência da tune em
  `escreverNaEcu`). Não precisa de tune aprovada: lê as 15 páginas por
  `PAGE_SIZES` pro backup. Pede pra pisar e soltar antes da 1ª captura: o
  filtro do TPS no firmware arredonda pra baixo e, subindo, pode parar uns
  passos antes do valor real. Salva em `POST cars/:id/calibracao/tps`.
  **Gravar a tune não desfaz a calibração** (`escolherTps`, decidido depois
  de ler a ECU): vale a da ECU se tpsMax − tpsMin ≥ 100, mesmo feita no
  TunerStudio; senão a salva no carro; senão a da base, com aviso. A tune
  de outra assinatura de firmware é recusada: os offsets seriam outros.
  Testado com ECU simulada; **ainda não numa ECU de verdade**.
- Seção **Bluetooth do slot** da tela de firmware (`btPanel.js` +
  `btConfig.js`, sem depender do backend): com a ECU na USB, detecta o
  HC-05/HC-06 da v0.4 e grava nome, PIN e 115200 através da própria
  Speeduino — comando `'Y'` do patch `BT_AT_CONFIG` (formato em
  `obd2/firmware/speeduino/speeduino/bt_at.h`, README do firmware patch 5).
  O firmware faz uma troca AT por comando; detecção e sequência são daqui.
  A resposta chega depois de lixo (o que foi pro módulo em outra velocidade
  também sai pela USB): `sendCommandScan`/`findFrame` no `speeduino.js`
  acham o quadro pelo CRC. HC-05: mini AT com KEY alto na velocidade atual,
  `AT+RESET` com timeout 0 (o KEY cai antes do boot; KEY alto no boot = AT
  completo a 38400, que tem recuperação). HC-06: linvor sem CR/LF ou clone
  com CR/LF. Testes com módulos simulados em `test/btConfig.test.mjs`.
  Ainda sem teste em bancada. Fora da imagem de produção junto com a tela.

## Ainda não portado

Tela de ponto (`KnockWatch` + `IgnitionChartView` do lambda_android, com REF
e bipe) e ajuste de célula de VE/ponto
pelo app (ver o plano no `CLAUDE.md` do obd2: RAM primeiro, sem burn, Δ nas 4
células; os comandos de página já existem no `speeduino.js`, usados pelos
ajustes da injeção).
