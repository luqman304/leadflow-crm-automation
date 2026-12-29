# The public sample site only. A client installation uses docker-compose.yml with n8n.
FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY apps-script ./apps-script
COPY config ./config
COPY sandbox ./sandbox
COPY scripts ./scripts
COPY src ./src
COPY live ./live
USER node
ENV PORT=10000
EXPOSE 10000
CMD ["node", "live/server.mjs"]
