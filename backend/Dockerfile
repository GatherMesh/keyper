FROM node:22-bookworm-slim AS web
WORKDIR /web
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --ignore-scripts --non-interactive
COPY firebase.json quasar.config.ts index.html postcss.config.js tsconfig.json env.d.ts eslint.config.js ./
COPY src ./src
COPY public ./public
ENV KEYPER_STACK=1
RUN npm run postinstall && npm run build

FROM node:22-bookworm-slim AS build
WORKDIR /build/backend
COPY backend/package*.json ./
RUN npm ci
COPY functions/src ../functions/src
COPY backend/build.mjs backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run typecheck && npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ARG COMMIT_SHA=local
ENV NODE_ENV=production COMMIT_SHA=$COMMIT_SHA
COPY --from=build /build/backend/node_modules ./node_modules
COPY --from=build /build/backend/dist ./dist
COPY --from=web /web/dist/rust ./public
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:8080/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","dist/main.mjs"]
