FROM node:24-alpine AS base
WORKDIR /app
RUN npm install --global npm@11.21.3 && npm cache clean --force

FROM base AS builder
ENV DATABASE_URL=postgresql://postgres:postgres@localhost:5432/ai_secretary?schema=public
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json

RUN npm ci --workspace @ai-secretary/api --include-workspace-root

COPY apps/api ./apps/api
COPY packages/voice-catalog.json ./packages/voice-catalog.json

RUN npm run db:generate --workspace @ai-secretary/api
RUN npm run build --workspace @ai-secretary/api

FROM builder AS prod-deps
ENV NODE_ENV=production

RUN npm prune --omit=dev --workspace @ai-secretary/api --include-workspace-root \
  && npm cache clean --force \
  && echo "Production dependencies pruned"

FROM base AS runtime
ENV NODE_ENV=production

COPY --from=prod-deps /app/package.json ./package.json
COPY --from=prod-deps /app/package-lock.json ./package-lock.json
COPY --from=prod-deps /app/apps/api/package.json ./apps/api/package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma/client ./node_modules/@prisma/client
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/packages/voice-catalog.json ./packages/voice-catalog.json
COPY --from=builder /app/apps/api/prisma ./apps/api/prisma
COPY --from=builder /app/apps/api/prisma.config.ts ./apps/api/prisma.config.ts

EXPOSE 4000

CMD ["sh", "-c", "npm run db:deploy --workspace @ai-secretary/api && npm run start --workspace @ai-secretary/api"]
