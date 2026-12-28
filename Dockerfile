FROM node:24-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/api packages/api
COPY packages/web packages/web
RUN pnpm install --frozen-lockfile && \
    pnpm --filter @impression/shared build --sourceMap && \
    pnpm --filter @impression/api build --sourceMap --declaration false && \
    pnpm --filter @impression/web build && \
    pnpm --filter @impression/api deploy --prod /out
RUN rm -rf /out/dist/eval /out/dist/test-*

FROM node:24-slim
WORKDIR /app/packages/api
COPY --from=build --chown=node:node /out/node_modules ./node_modules
COPY --from=build --chown=node:node /out/package.json ./
COPY --from=build --chown=node:node /out/dist ./dist
COPY --from=build --chown=node:node /out/drizzle/*.sql ./drizzle/
COPY --from=build --chown=node:node /out/drizzle/meta/_journal.json ./drizzle/meta/
COPY --from=build --chown=node:node /app/packages/web/dist /app/packages/web/dist
COPY --chown=node:node packages/api/admin /usr/local/bin/admin
ENV PORT=3000 NODE_ENV=production NODE_OPTIONS=--enable-source-maps
EXPOSE 3000
USER node
CMD ["sh", "-c", "node dist/db/migrate-cli.js && exec node dist/index.js"]
