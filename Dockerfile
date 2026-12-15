# One image for all six services (a monorepo) — each container runs a
# different service via its start command in docker-compose. git isn't
# needed at runtime; tsx runs the TypeScript directly.
FROM node:26-slim
WORKDIR /app

# Copy manifests first for layer caching, then install the whole workspace.
COPY package*.json ./
COPY shared/package.json ./shared/
COPY services/order/package.json ./services/order/
COPY services/inventory/package.json ./services/inventory/
COPY services/payment/package.json ./services/payment/
COPY services/shipping/package.json ./services/shipping/
COPY services/notification/package.json ./services/notification/
COPY services/tracking/package.json ./services/tracking/
RUN npm install

COPY . .

# Default command is overridden per-service in docker-compose.
CMD ["npx", "tsx", "services/order/src/index.ts"]
