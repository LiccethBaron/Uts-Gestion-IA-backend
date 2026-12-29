import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  tlsWarningLogged?: boolean;
};

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const STRICT_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);

const checkProductionDatabaseTls = (): void => {
  if (globalForPrisma.tlsWarningLogged || process.env.NODE_ENV !== 'production') {
    return;
  }

  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) return;

  try {
    const parsed = new URL(rawUrl);
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase() ?? '';
    if (!LOCAL_DB_HOSTS.has(parsed.hostname) && !STRICT_SSL_MODES.has(sslMode)) {
      globalForPrisma.tlsWarningLogged = true;
      console.warn(
        '[UTS-BACKEND][SECURITY] DATABASE_URL en producción apunta a un servidor remoto sin ?sslmode=require explícito. Agrega sslmode=require a la cadena de conexión.'
      );
    }
  } catch {
    // URL malformada será reportada por Prisma al conectar
  }
};

checkProductionDatabaseTls();

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
  });

// Reutilizar el singleton en desarrollo (HMR) y en invocaciones calientes serverless (Vercel)
globalForPrisma.prisma = prisma;
