FROM node:22-bookworm-slim AS deps

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-bookworm-slim

ENV NODE_ENV=production
ENV HOME=/home/node
ENV ZYLOS_DIR=/home/node/zylos
ENV LARK_TRANSPORT=websocket

WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node . .

RUN mkdir -p /home/node/zylos/components/lark/logs /home/node/zylos/components/lark/media \
  && chown -R node:node /home/node/zylos /app \
  && chmod +x docker/entrypoint.sh

USER node
EXPOSE 3457

ENTRYPOINT ["./docker/entrypoint.sh"]
CMD ["node", "src/index.js"]
