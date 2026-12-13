FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY . .
RUN npm run build
RUN mkdir -p /app/dist/proto && if [ -d /app/src/proto ]; then cp -r /app/src/proto/* /app/dist/proto/ 2>/dev/null || true; fi
RUN mkdir -p /app/migrations_stage && if [ -d /app/migrations ]; then cp -r /app/migrations/* /app/migrations_stage/ 2>/dev/null || true; fi

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV SERVICE_NAME=organization-service
ENV PORT=4012
ENV GRPC_PORT=50062

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/migrations_stage ./migrations
EXPOSE 4012
EXPOSE 50062

HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '4012') + '/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

USER node
CMD ["node", "dist/server.js"]
