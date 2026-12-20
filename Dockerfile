FROM node:26-trixie-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    CHECKPOINT_DISABLE=1

FROM base AS deps
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund

FROM base AS prismacli
WORKDIR /pc
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    node -e 'const fs = require("node:fs"); \
      const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")); \
      const all = { ...pkg.dependencies, ...pkg.devDependencies }; \
      const keep = ["prisma", "@prisma/orm-postgres", "@prisma/orm-framework", "@prisma/orm-family-sql", "@prisma/orm-target-postgres", "@prisma/orm-toolchain", "@prisma/prisma7", "temporal-polyfill", "dotenv", "pg"]; \
      for (const name of keep) if (!all[name]) throw new Error(name + " is missing from package.json"); \
      fs.writeFileSync("package.json", JSON.stringify({ name: pkg.name, private: true, \
        dependencies: Object.fromEntries(keep.map((name) => [name, all[name]])), \
        overrides: pkg.overrides, allowScripts: { prisma: true, "@prisma/engines": true } }));' \
  && npm install --omit=dev --no-audit --no-fund --no-update-notifier \
  && node node_modules/@prisma/prisma7/build/prisma7.js --version

FROM deps AS builder
COPY prisma.config.ts ./
COPY prisma/schema ./prisma/schema
RUN npm run db:generate
COPY next.config.ts postcss.config.mjs tsconfig.json ./
COPY scripts/build-keeper.mjs scripts/check-*.mjs ./scripts/
COPY lang ./lang
COPY public ./public
COPY src ./src
ARG NEXT_PUBLIC_SENTRY_DSN=
RUN NODE_OPTIONS=--max-old-space-size=8192 \
    DATABASE_URL=postgresql://build:build@localhost:5432/build \
    APP_SECRET=build-only-placeholder-not-a-secret-000000 \
    npm run build && npm run keeper:build

FROM base AS runner
LABEL org.opencontainers.image.title="LLM Hub" \
      org.opencontainers.image.description="Self-hosted OpenAI-compatible LLM gateway with an admin console" \
      org.opencontainers.image.source="https://github.com/nicolaeser/llmhub"
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_MANUAL_SIG_HANDLE=true
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
RUN install -d -o node -g node -m 0755 /models \
  && install -d -o node -g node -m 0700 /login-journal \
  && install -d -o root -g root -m 0700 /root/.llmhub-updater
VOLUME ["/login-journal", "/root/.llmhub-updater"]
COPY --from=prismacli --chown=node:node /pc/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
COPY --chown=node:node prisma/schema ./prisma/schema
COPY --chown=node:node prisma/migrations ./prisma/migrations
COPY --chown=node:node prisma/contract-migrations ./prisma/contract-migrations
COPY --from=builder --chown=node:node /app/src/generated/prisma ./src/generated/prisma
COPY --chown=node:node prisma.config.ts prisma7.config.ts \
    scripts/start.mjs scripts/startup-status.mjs scripts/prisma-runner.mjs scripts/migrate-deploy.mjs \
    scripts/recover-compatibility.mjs scripts/mcp-access-preflight.mjs scripts/updater.mjs scripts/redactor.mjs ./
COPY --chown=node:node scripts/updater ./updater
COPY --chown=node:node scripts/redactor ./redactor
COPY --from=builder --chown=node:node /app/.next/keeper ./keeper
ARG BUILD_ID=development
ENV BUILD_ID=${BUILD_ID}
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
  && rm -rf /var/lib/apt/lists/*
RUN --mount=type=secret,id=antigravity_client_secret,required=false \
    if [ -s /run/secrets/antigravity_client_secret ]; then \
      install -o root -g node -m 0440 /run/secrets/antigravity_client_secret antigravity-client-secret; \
    fi
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/internal-api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "start.mjs"]
