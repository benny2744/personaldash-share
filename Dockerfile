FROM node:22-alpine AS base

FROM base AS native-helper
RUN apk add --no-cache gcc musl-dev linux-headers
COPY native/exchange-relocate.c /src/exchange-relocate.c
RUN cc -O2 -Wall -Wextra -Werror -o /exchange-relocate /src/exchange-relocate.c

# Install dependencies only when needed
FROM base AS deps
# Check https://github.com/nodejs/docker-node/tree/b4117f9333da4138b03a546ec926ef50a31506c3#nodealpine to understand why libc6-compat might be needed.
RUN apk add --no-cache libc6-compat
WORKDIR /app

RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

# Rebuild the source code only when needed
FROM base AS builder
WORKDIR /app
RUN corepack enable

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /root/.cache/node/corepack /root/.cache/node/corepack
COPY . .

ARG NEXT_PUBLIC_HOST_HOME=/home/user
ARG NEXT_PUBLIC_HOST_BRAIN_DIR=brain
ARG NEXT_PUBLIC_HOST_EXCHANGE_DIR=exchange
ARG NEXT_PUBLIC_OPENCODE_URL
ARG NEXT_PUBLIC_OPENCODE_HOSTS
ENV NEXT_PUBLIC_HOST_HOME=$NEXT_PUBLIC_HOST_HOME
ENV NEXT_PUBLIC_HOST_BRAIN_DIR=$NEXT_PUBLIC_HOST_BRAIN_DIR
ENV NEXT_PUBLIC_HOST_EXCHANGE_DIR=$NEXT_PUBLIC_HOST_EXCHANGE_DIR
ENV NEXT_PUBLIC_OPENCODE_URL=$NEXT_PUBLIC_OPENCODE_URL
ENV NEXT_PUBLIC_OPENCODE_HOSTS=$NEXT_PUBLIC_OPENCODE_HOSTS

# Generate Prisma client natively into the flat node_modules
RUN pnpm exec prisma generate

# Next.js telemetry
ENV NEXT_TELEMETRY_DISABLED=1
ENV PRISMA_CLIENT_ENGINE_TYPE="library"
ENV DATABASE_URL="postgresql://user:***@localhost:5432/workdash"
ENV VAULT_PATH="/vault"
ENV MEETING_S3_ENDPOINT="http://localhost:9000"
ENV MEETING_S3_PUBLIC_BASE="http://localhost:9000"
ENV MEETING_S3_ACCESS_KEY="build"
ENV MEETING_S3_SECRET_KEY="build"
ENV QWEN_FILETRANS_BASE_URL="https://dashscope.aliyuncs.com/api/v1"

RUN pnpm run build

# Production image, copy all the files and run next
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PRISMA_CLIENT_ENGINE_TYPE="library"

# ffmpeg retained for optional audio conversion helpers (chat voice is Qwen realtime PCM).
RUN apk add --no-cache ffmpeg
# dws (DingTalk Workspace CLI) declares the glibc interpreter. Since v1.0.65 it
# is CGO/glibc-dynamic (libc/libm/libpthread/libdl/libresolv), so the runner
# needs the musl-compat shims; the /lib64 loader symlink alone no longer suffices.
RUN apk add --no-cache libc6-compat gcompat \
 && mkdir -p /lib64 && ln -sf /lib/ld-musl-x86_64.so.1 /lib64/ld-linux-x86-64.so.2

# Add standard user/group
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy standalone output
COPY --from=native-helper /exchange-relocate /usr/local/bin/exchange-relocate
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nextjs:nodejs /app/prisma ./prisma
COPY --from=builder --chown=nextjs:nodejs /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder --chmod=755 /app/lib/meetingPipeline/opencode/agents ./lib/meetingPipeline/opencode/agents

# COPY preserves host file modes — with a restrictive host umask (077) the
# runtime assets can be owner-only. The compose runtime user (uid 1000) then
# cannot read Prisma files or traverse public assets such as icons.
RUN chmod -R a+rX /app/prisma /app/prisma.config.ts /app/public

USER nextjs

EXPOSE 3001

ENV PORT=3001
ENV HOSTNAME="0.0.0.0"

COPY docker-entrypoint.sh /docker-entrypoint.sh
USER root
RUN chmod +x /docker-entrypoint.sh
USER nextjs

CMD ["/docker-entrypoint.sh"]
