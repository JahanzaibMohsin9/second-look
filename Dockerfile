FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY tsconfig*.json ./
COPY scripts scripts
COPY src src
COPY demo demo
COPY flutter flutter
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 TRUST_PROXY=1
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit
COPY --chmod=a=rX server server
COPY --from=build --chmod=a=rX /app/public public
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s CMD wget -qO- http://127.0.0.1:8787/api/symbols > /dev/null || exit 1
CMD ["node", "server/relay.mjs"]
