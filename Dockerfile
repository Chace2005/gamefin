# Stage 1: Build React Web UI
FROM node:22-slim AS web-builder
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# Stage 2: Production Server
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8097
ENV GAMEFIN_DATA_DIR=/data

COPY server/package*.json ./server/
RUN npm --prefix server ci --omit=dev

COPY server/ ./server/
COPY --from=web-builder /app/web/dist ./web/dist

VOLUME ["/data", "/games"]
EXPOSE 8097

CMD ["node", "--no-warnings=ExperimentalWarning", "server/src/index.js"]
