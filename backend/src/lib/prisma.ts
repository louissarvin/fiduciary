import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../prisma/generated/client.ts';
import { env } from '../config/main-config.ts';

export const prisma = new PrismaClient({
  // pg has no connect timeout by default.
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5_000 }),
});

export { Prisma } from '../../prisma/generated/client.ts';
