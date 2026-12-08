# DataClinic Studio for Cloudflare Containers (linux/amd64).
# Build from the repo root:
#   docker build -f deploy/cloudflare/Dockerfile -t dataclinic-studio:local .
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates libgomp1 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
# tsx is a devDependency and `npm start` loads the TypeScript server through it.
# NODE_ENV=production is set only after install so npm ci keeps that toolchain.
RUN npm ci --include=dev --no-audit --no-fund

COPY . .

ENV HOST=0.0.0.0 \
    PORT=8080 \
    DATACLINIC_PUBLIC=1 \
    DATACLINIC_PUBLIC_ORIGINS=https://dataclinic.dynamaxvv.me,https://dataclinic.dynamaxvv.workers.dev \
    DATACLINIC_CACHE_DIR=/tmp/dataclinic-cache \
    DATACLINIC_RUNS_DIR=/tmp/dataclinic-runs \
    XDG_CACHE_HOME=/tmp/dataclinic-xdg-cache \
    NODE_ENV=production

EXPOSE 8080

RUN mkdir -p /tmp/dataclinic-cache /tmp/dataclinic-runs /tmp/dataclinic-xdg-cache \
  && chown -R node:node /app /tmp/dataclinic-cache /tmp/dataclinic-runs /tmp/dataclinic-xdg-cache

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||'8080')+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "start"]
