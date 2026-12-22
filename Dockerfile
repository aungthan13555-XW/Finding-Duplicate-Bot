FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# better-sqlite3 may need a native build on Railway; provide a complete toolchain.
RUN apt-get update \\
    && apt-get install -y --no-install-recommends python3 make g++ \\
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

ENV DATA_DIR=/data
CMD ["npm", "start"]
