import crypto from 'crypto';
import { type Request, type Response, type NextFunction } from 'express';
import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';

declare global {
  namespace Express {
    interface Request {
      rawBody?: Buffer;
    }
  }
}

const CHALLENGE_REGEX = /^[A-Za-z0-9._-]{1,256}$/;
const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/i;

export const isValidDropboxChallenge = (value: unknown): value is string =>
  typeof value === 'string' && CHALLENGE_REGEX.test(value);

/**
 * Verifica criptográficamente la firma HMAC-SHA256 de Dropbox en tiempo constante
 * sobre los bytes originales (`rawBody`) del request (PDG-87).
 */
export const verifyDropboxWebhookSignature = (
  rawBody: Buffer,
  signatureHeader: string,
  secret: string
): boolean => {
  if (!secret || !HEX_SHA256_REGEX.test(signatureHeader)) {
    return false;
  }

  const expectedBuffer = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const providedBuffer = Buffer.from(signatureHeader, 'hex');

  if (expectedBuffer.length !== providedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
};

/**
 * Validador HMAC para Webhooks de Dropbox (PDG-87 - Seguridad Cloud)
 * - Procesa y valida el challenge de verificación en peticiones GET
 * - Exige firma HMAC-SHA256 obligatoria sobre rawBody con comparación en tiempo constante en POST
 * - Rechaza cualquier método HTTP distinto de GET/POST
 */
export const validateDropboxWebhook = (req: Request, res: Response, next: NextFunction): void => {
  // 1. Verificación del desafío inicial de Dropbox (Challenge GET)
  if (req.method === 'GET') {
    const challenge = req.query.challenge;
    if (!isValidDropboxChallenge(challenge)) {
      next(new AppError('Parámetro challenge ausente o inválido en verificación de webhook', 400));
      return;
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(challenge);
    return;
  }

  // 2. Validación estricta de firma HMAC en notificaciones POST (fail-closed)
  if (req.method === 'POST') {
    const secret = env.DROPBOX_CLIENT_SECRET?.trim();
    if (!secret) {
      next(
        new AppError(
          'Webhook de Dropbox deshabilitado: secreto de verificación no configurado',
          403
        )
      );
      return;
    }

    const rawSignature = req.headers['x-dropbox-signature'];
    const signature = typeof rawSignature === 'string' ? rawSignature.trim() : '';
    if (!signature) {
      next(new AppError('Cabecera x-dropbox-signature obligatoria en el webhook de Dropbox', 401));
      return;
    }

    if (!Buffer.isBuffer(req.rawBody)) {
      next(
        new AppError(
          'No se pudo verificar el cuerpo original (rawBody) del webhook de Dropbox',
          400
        )
      );
      return;
    }

    if (!verifyDropboxWebhookSignature(req.rawBody, signature, secret)) {
      next(new AppError('Firma HMAC del Webhook de Dropbox no válida', 403));
      return;
    }

    next();
    return;
  }

  next(new AppError('Método HTTP no permitido en el webhook de Dropbox', 405));
};

