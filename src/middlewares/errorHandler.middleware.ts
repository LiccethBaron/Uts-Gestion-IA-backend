import { type Request, type Response, type NextFunction } from 'express';
import { AppError } from '../utils/appError.js';

interface HttpBodyParserError extends Error {
  status?: number;
  statusCode?: number;
  type?: string;
}

export const errorHandler = (
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.message,
    });
    return;
  }

  const bodyErr = err as HttpBodyParserError;
  if (bodyErr.type === 'entity.too.large' || bodyErr.status === 413 || bodyErr.statusCode === 413) {
    res.status(413).json({
      success: false,
      error: 'El tamaño de la carga JSON excede el límite permitido (256 KB).',
    });
    return;
  }

  if (
    bodyErr instanceof SyntaxError &&
    (bodyErr.status === 400 || bodyErr.statusCode === 400 || bodyErr.type === 'entity.parse.failed')
  ) {
    res.status(400).json({
      success: false,
      error: 'El cuerpo JSON de la solicitud está malformado.',
    });
    return;
  }

  console.error('Unhandled Internal Error:', err);

  res.status(500).json({
    success: false,
    error: 'Error interno del servidor. Por favor intenta más tarde.',
  });
};

