import { type Request, type Response, type NextFunction } from 'express';
import { AppError } from '../utils/appError.js';
import { type AuthService } from '../services/auth.service.js';
import {
  type LoginDTO,
  type CreateUserDTO,
  type ListUsersQueryDTO,
  type UpdateUserDTO,
  type UpdateUserParamsDTO,
} from '../dtos/auth.dto.js';

export class AuthController {
  private readonly authService: AuthService;

  constructor(authService: AuthService) {
    this.authService = authService;
  }

  /**
   * CU05: Inicio de sesión de administradores
   */
  public login = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await this.authService.login(req.body as LoginDTO);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  };

  /**
   * Perfil del usuario autenticado (validación de sesión activa)
   */
  public me = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user?.userId) {
        throw new AppError('No autenticado', 401);
      }
      const user = await this.authService.getAuthenticatedProfile(req.user.userId);
      res.status(200).json({ success: true, data: user });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU06: Catálogo de roles administrativos
   */
  public listRoles = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const roles = await this.authService.listRoles();
      res.status(200).json({ success: true, data: roles });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU06: Listado y filtrado de cuentas administrativas
   */
  public listUsers = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await this.authService.listUsers(req.query as unknown as ListUsersQueryDTO);
      res.status(200).json({
        success: true,
        total: result.total,
        count: result.count,
        summary: result.summary,
        data: result.data,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU06: Creación de cuentas administrativas por el Administrador principal
   */
  public createSubadmin = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const actorUserId = req.user?.userId;
      if (!actorUserId) {
        throw new AppError('No autenticado', 401);
      }
      const created = await this.authService.createSubadmin(req.body as CreateUserDTO, actorUserId);
      res.status(201).json({
        success: true,
        message: 'Usuario creado exitosamente',
        data: created,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU06: Actualización de cuentas administrativas (baja lógica vía estadoActivo)
   */
  public updateUser = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const actorUserId = req.user?.userId;
      if (!actorUserId) {
        throw new AppError('No autenticado', 401);
      }
      const { id } = req.params as unknown as UpdateUserParamsDTO;
      const updated = await this.authService.updateUser(id, req.body as UpdateUserDTO, actorUserId);
      res.status(200).json({
        success: true,
        message: 'Usuario actualizado exitosamente',
        data: updated,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU06 / PDG-86: Eliminación controlada de cuentas administrativas inactivas
   */
  public deleteUser = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const actorUserId = req.user?.userId;
      if (!actorUserId) {
        throw new AppError('No autenticado', 401);
      }
      const { id } = req.params as unknown as UpdateUserParamsDTO;
      const deleted = await this.authService.deleteUser(id, actorUserId);
      res.status(200).json({
        success: true,
        message: 'Usuario eliminado exitosamente',
        data: {
          id: deleted.id,
        },
      });
    } catch (error) {
      next(error);
    }
  };
}
