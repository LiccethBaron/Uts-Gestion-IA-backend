import cors, { type CorsOptions } from 'cors';
import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';

const getAllowedOrigins = (): string[] =>
  env.CORS_ORIGIN.split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

const isAllowedFrontendVercelOrigin = (origin: string): boolean =>
  /^https:\/\/uts-gestion-ia-frontend(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(origin);

const matchesAllowedPattern = (origin: string, pattern: string): boolean => {
  if (pattern === '*') return true;
  if (pattern.toLowerCase() === origin.toLowerCase()) return true;

  // Permite comodines simples configurados en CORS_ORIGIN (ej. https://*.vercel.app)
  if (pattern.includes('*')) {
    const escaped = pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '[a-z0-9-]+');
    return new RegExp(`^${escaped}$`, 'i').test(origin);
  }

  return false;
};

const corsOptions: CorsOptions = {
  origin: (requestOrigin, callback) => {
    // Permite clientes sin cabecera Origin (Postman, Thunder Client, pg_cron, webhooks de Dropbox)
    if (!requestOrigin) {
      callback(null, true);
      return;
    }

    const normalizedOrigin = requestOrigin.replace(/\/+$/, '');
    const allowedOrigins = getAllowedOrigins();

    if (
      isAllowedFrontendVercelOrigin(normalizedOrigin) ||
      allowedOrigins.some((pattern) => matchesAllowedPattern(normalizedOrigin, pattern))
    ) {
      callback(null, true);
      return;
    }

    callback(new AppError(`Origen no permitido por la política CORS: ${requestOrigin}`, 403));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-cron-key', 'x-dropbox-signature'],
  credentials: true,
  optionsSuccessStatus: 204,
};

/**
 * Middleware CORS que restringe las peticiones cruzadas a los orígenes autorizados en CORS_ORIGIN
 * y los dominios oficiales/preview del frontend UTS en Vercel.
 */
export const corsMiddleware = cors(corsOptions);
