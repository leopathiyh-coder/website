FROM node:24-alpine
RUN apk add --no-cache docker-cli
WORKDIR /app
COPY panel/package.json panel/package-lock.json* /app/panel/
RUN cd /app/panel && npm ci --omit=dev
COPY panel /app/panel
EXPOSE 4173
ENV NODE_ENV=production PANEL_HOST=0.0.0.0 PANEL_PORT=4173
CMD ["node", "panel/server.js"]
