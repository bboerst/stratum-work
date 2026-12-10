# Stage 1: Build the Next.js app
FROM node:24.23.0-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS builder

WORKDIR /app

# Install dependencies
COPY package.json package-lock.json* ./
RUN npm ci

# Copy the application source
COPY . .

# Build the application if production
ARG ENVIRONMENT=production
# (development: no build; create an empty .next so the runner stage's COPY succeeds and `next dev` takes over)
RUN if [ "$ENVIRONMENT" = "production" ]; then npm run build; else mkdir -p .next; fi

# Stage 2: Run the application
FROM node:24.23.0-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS runner

WORKDIR /app

# Copy necessary files from the builder stage
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/package-lock.json* ./
# next start reads next.config.mjs at runtime (expireTime, cacheHandler); without it, Next's defaults apply
COPY --from=builder /app/next.config.mjs ./next.config.mjs
COPY --from=builder /app/cache-handler.mjs ./cache-handler.mjs

# Install production dependencies only if in production
ARG ENVIRONMENT=production
RUN if [ "$ENVIRONMENT" = "production" ]; then npm ci --production; else npm ci; fi

EXPOSE 3000

# Set the environment variable
ENV ENVIRONMENT=${ENVIRONMENT}

# Command to run based on the environment
CMD ["sh", "-c", "if [ \"$ENVIRONMENT\" = \"production\" ]; then npm start; else npm run dev; fi"]