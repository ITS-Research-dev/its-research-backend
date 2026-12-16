# ---- Stage 1: Builder ----
FROM node:22-alpine AS builder

# Prisma di Alpine butuh openssl
RUN apk add --no-cache openssl

WORKDIR /app

# Copy manifest dulu untuk layer caching
COPY package.json package-lock.json ./
COPY prisma ./prisma/

# Install semua dependency (termasuk devDeps untuk build)
RUN npm ci

# Copy sisa source
COPY . .

# Generate Prisma client dan build NestJS
RUN npx prisma generate
RUN npm run build

# ---- Stage 2: Production ----
FROM node:22-alpine AS production

RUN apk add --no-cache openssl

WORKDIR /app

COPY package.json package-lock.json ./
COPY prisma ./prisma/

# Install production dependencies saja
RUN npm ci --omit=dev

# Ambil Prisma client yang sudah di-generate dari builder
# (tidak perlu prisma CLI di image produksi)
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma

# Copy hasil build
COPY --from=builder /app/dist ./dist

EXPOSE 3000

CMD ["node", "dist/src/main"]