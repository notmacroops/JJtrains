FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    CHROME_PATH=/usr/bin/chromium \
    CHROME_NO_SANDBOX=1

WORKDIR /app
COPY . .

EXPOSE 3000

CMD ["node", "server.mjs"]
