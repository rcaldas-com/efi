# Produção. Sem passo de build: HTML/CSS/JS puro, ES modules direto no
# navegador. O dev não usa esta imagem (o compose da stack monta src/ num
# nginx:alpine com nginx.dev.conf).
FROM nginx:alpine
LABEL maintainer="RCaldas <docker@rcaldas.com>"
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY src /usr/share/nginx/html
# A tela de firmware fica fora da produção por enquanto: depende do backend
# local (/api/fw, obd2/firmware/server.py), que compila e escreve no
# inventário. Quando for publicada (suporte remoto a clientes), entra com
# login. Sem estes arquivos, o app.js esconde o link.
RUN rm -f /usr/share/nginx/html/firmware.html \
          /usr/share/nginx/html/js/firmware.js \
          /usr/share/nginx/html/js/stk500v2.js \
          /usr/share/nginx/html/js/btPanel.js \
          /usr/share/nginx/html/js/btConfig.js \
          /usr/share/nginx/html/css/firmware.css
EXPOSE 80
