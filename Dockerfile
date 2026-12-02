FROM node:22-alpine

RUN apk add --no-cache ffmpeg ttf-dejavu

WORKDIR /app

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

COPY . .
RUN npm run build

ENV PORT=3000
ENV CLOUDSUB_DATA=/data
ENV CLOUDSUB_CLEAN_START=true

VOLUME ["/data"]
EXPOSE 3000 8095

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1

CMD ["npx", "tsx", "server.ts", "--prod"]
