# Образ для любого контейнерного хостинга: Northflank, Amvera, Fly, VPS с Docker.
# Собирает монорепозиторий (server + client) и запускает один процесс,
# который отдаёт и API, и собранный фронт с одного порта.

FROM node:22-bookworm-slim AS build
WORKDIR /app

# Сначала только манифесты — слой с зависимостями кэшируется между сборками.
COPY package.json package-lock.json .npmrc ./
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci --include=dev

# Исходники. node_modules отфильтрован .dockerignore.
COPY server server
COPY client client
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=4000

# Зависимости берём из слоя сборки: там уже стоит всё, что нужно рантайму,
# и не приходится бороться с include=dev из .npmrc.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
# Иконки прайса лежат в git и отдаются статикой из server/uploads/prices.
COPY --from=build /app/server/uploads ./server/uploads
COPY --from=build /app/client/package.json ./client/package.json
COPY --from=build /app/client/dist ./client/dist

RUN chown -R node:node /app
USER node

EXPOSE 4000

# Миграции и bootstrap-владелец выполняются при старте (server/dist/index.js).
CMD ["node", "server/dist/index.js"]
