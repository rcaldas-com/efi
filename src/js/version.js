// Versão do app, mostrada discreta no topo do menu (saber se o PWA já pegou
// o deploy novo). Em dev fica 'dev'; a imagem de produção reescreve este
// arquivo no build (Dockerfile): commit curto se o build passar GIT_SHA,
// senão um hash curto do conteúdo servido — muda a cada deploy que muda
// algum arquivo. Faz parte do SHELL do service worker, então anda junto com
// o resto do código em cache.
export const VERSION = 'dev';
