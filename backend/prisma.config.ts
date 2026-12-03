// Prisma CLI under Bun does not read .env on its own.
import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `?? ''` keeps `prisma generate` working in Docker builds without a database.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
