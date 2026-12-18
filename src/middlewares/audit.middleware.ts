import { type Request, type Response, type NextFunction } from 'express';
import { prisma } from '../config/database.js';
import { PIISanitizer } from '../utils/piiSanitizer.js';

interface AuditableResponseBody {
  total?: unknown;
  count?: unknown;
  modo?: unknown;
  data?: unknown;
}

/**
 * Middleware para auditoría asíncrona de consultas y descargas (RF-14)
 * Registra en la tabla oficial `LOGS_USER`.
 */
export const auditQuery = (accion: 'BUSQUEDA' | 'DESCARGA') => {
  return (req: Request, res: Response, next: NextFunction): void => {
    const originalJson = res.json.bind(res);

    res.json = (body: unknown) => {
      if (res.statusCode < 400) {
        // Disparar persistencia asíncrona no bloqueante
        setImmediate(async () => {
          try {
            const rawQuery = typeof req.query.q === 'string' ? req.query.q : '';
            const sanitizedQuery = PIISanitizer.sanitize(rawQuery);
            const userId = req.user?.userId ?? null;
            const parsedBody =
              body && typeof body === 'object' ? (body as AuditableResponseBody) : null;

            const totalResultados =
              typeof parsedBody?.total === 'number'
                ? parsedBody.total
                : Array.isArray(parsedBody?.data)
                  ? parsedBody.data.length
                  : typeof parsedBody?.count === 'number'
                    ? parsedBody.count
                    : 0;

            const modoBusqueda =
              typeof parsedBody?.modo === 'string'
                ? parsedBody.modo
                : typeof req.query.modo === 'string'
                  ? req.query.modo
                  : null;

            await prisma.logUser.create({
              data: {
                userId,
                accion,
                entidad: 'DOCUMENTOS',
                contenidoNuevo: {
                  terminoBusqueda: sanitizedQuery || null,
                  resultadosObtenidos: totalResultados,
                  modoBusqueda,
                },
              },
            });
          } catch (auditError) {
            console.error('Error registrando auditoría en logs_user:', auditError);
          }
        });
      }

      return originalJson(body);
    };

    next();
  };
};
