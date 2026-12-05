# Digest pinned so the tag cannot be swapped under us; bump tag and digest together.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
# openssl for the Prisma schema engine (pre-deploy migrations run from this image).
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bunx prisma generate
ENV NODE_ENV=production
USER bun
EXPOSE 3700
# Exec form so Bun is PID 1 and receives SIGTERM for graceful drain.
ENTRYPOINT ["bun", "index.ts"]
