FROM node:22-bookworm-slim AS base
WORKDIR /app
RUN corepack enable

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/gateway/package.json apps/gateway/package.json
COPY packages ./packages
RUN pnpm install --frozen-lockfile

FROM deps AS runner
WORKDIR /app
COPY . .
WORKDIR /app/apps/api
CMD ["pnpm", "start"]
