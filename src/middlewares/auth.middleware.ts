import { type Request, type Response, type NextFunction } from 'express';
import { type AuthUserPayload } from '../types/auth.types.js';
import { type AuthService } from '../services/auth.service.js';
import { isValidRole } from '../services/auth.service.js';
import { type UserRepository } from '../repositories/user.repository.js';
import { AppError } from '../utils/appError.js';

// Extensión de la interfaz Request de Express
declare global {
  namespace Express {
    interface Request {
      user?: AuthUserPayload;
    }
  }
}

const BEARER_REGEX = /^Bearer\s+(\S+)$/i;

const resolveUserFromToken = async (
  token: string,
  authService: AuthService,
  userRepository: UserRepository
): Promise<AuthUserPayload> => {
  const claims = await authService.verifyAccessToken(token);

  const dbUser = await userRepository.findByIdWithRole(claims.userId);
  if (!dbUser) {
    throw new AppError('Usuario autenticado no encontrado', 401);
  }
  if (!dbUser.estadoActivo) {
    throw new AppError('Cuenta de usuario inactiva', 401);
  }

  const rol = dbUser.rol.nombre;
  if (!isValidRole(rol)) {
    throw new AppError('Rol de usuario no reconocido', 403);
  }

  return { userId: dbUser.id, email: dbUser.email, rol };
};

/**
 * Autenticación JWT obligatoria (rutas administrativas).
 */
export const createAuthenticateJWT = (authService: AuthService, userRepository: UserRepository) => {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const match = BEARER_REGEX.exec(req.headers.authorization ?? '');
    if (!match || !match[1]) {
      next(new AppError('Acceso denegado: Token de autorización Bearer ausente o inválido', 401));
      return;
    }

    try {
      req.user = await resolveUserFromToken(match[1], authService, userRepository);
      next();
    } catch (error) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      console.error('Error verificando la sesión de usuario:', error);
      next(new AppError('Error al verificar la sesión de usuario', 500));
    }
  };
};

/**
 * Autenticación JWT opcional (rutas públicas auditadas): nunca bloquea la petición.
 * Sin token válido, `req.user` queda indefinido y la auditoría registra user_id = null.
 */
export const createOptionalAuthenticateJWT = (
  authService: AuthService,
  userRepository: UserRepository
) => {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const match = BEARER_REGEX.exec(req.headers.authorization ?? '');
    if (!match || !match[1]) {
      next();
      return;
    }

    try {
      req.user = await resolveUserFromToken(match[1], authService, userRepository);
    } catch {
      // Token inválido/expirado: se trata como usuario público anónimo
    }
    next();
  };
};
