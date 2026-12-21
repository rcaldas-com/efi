# Produção. Sem passo de build: HTML/CSS/JS puro, ES modules direto no
# navegador. O dev não usa esta imagem (o compose da stack monta src/ num
# nginx:alpine com nginx.dev.conf).
FROM nginx:alpine
LABEL maintainer="RCaldas <docker@rcaldas.com>"
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY src /usr/share/nginx/html
# A tela de firmware de dev fica fora da produção: depende do backend local
# (/api/fw, obd2/firmware/server.py), que compila e escreve no inventário.
# Sem ela, o app.js esconde o link. O gravador online (gravar.html, com
# login pela API do car app) vai pra produção e usa o mesmo css, o
# stk500v2.js/flasher.js e o btPanel.js.
RUN rm -f /usr/share/nginx/html/firmware.html \
          /usr/share/nginx/html/js/firmware.js
EXPOSE 80
