# Use a supported Node.js LTS image
FROM node:22-alpine

# Set the working directory inside the container
WORKDIR /app

# Copy package manifest and install production dependencies
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# Copy backend modules and frontend assets
COPY server.js mcp-server.js ./
COPY routes/ ./routes/
COPY services/ ./services/
COPY public/ ./public/

# Ensure cache directory for @xenova/transformers and app dir are owned by non-root user
RUN mkdir -p /app/.cache && chown -R node:node /app

USER node

EXPOSE 3000

ENV NODE_ENV=production
ENV PORT=3000
ENV NEO4J_URI=bolt://neo4j:7687
ENV NEO4J_USER=neo4j
ENV XDG_CACHE_HOME=/app/.cache

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "server.js"]
