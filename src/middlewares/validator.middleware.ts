import { type Request, type Response, type NextFunction } from 'express';
import { type ZodType, ZodError } from 'zod';

type RequestPart = 'body' | 'query' | 'params';

export const validateRequest = (schema: ZodType, part: RequestPart = 'body') => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = await schema.parseAsync(req[part]);
      if (part === 'body') {
        req.body = parsed;
      } else {
        // Express 5: req.query / req.params son getters de solo lectura
        Object.defineProperty(req, part, {
          value: parsed,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      }
      if (part === 'query') {
        Object.defineProperty(req, 'query', {
          value: parsed,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        req[part] = parsed;
      }
      next();
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({
          success: false,
          error: 'Error de validación en la solicitud',
          details: error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        });
        return;
      }
      next(error);
    }
  };
};
