import bcrypt from 'bcryptjs';
import { SignJWT, jwtVerify, errors as joseErrors } from 'jose';
import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';
import {
  type LoginDTO,
  type CreateUserDTO,
  type ListUsersQueryDTO,
  type UpdateUserDTO,
} from '../dtos/auth.dto.js';
import { type UserRepository, type UpdateUserData } from '../repositories/user.repository.js';
import { type AuditRepository } from '../repositories/audit.repository.js';
import {
  type AdminUserView,
  type AuthLoginResponse,
  type AuthUserPayload,
  type AuthenticatedUserView,
  type ListUsersResult,
  type RoleView,
  type UserRole,
  type VerifiedTokenClaims,
} from '../types/auth.types.js';

const BCRYPT_SALT_ROUNDS = 12;
const VALID_ROLES: readonly UserRole[] = ['ADMINISTRADOR', 'SUBADMINISTRADOR'];

// Hash ficticio (coste 12) para igualar tiempos de respuesta cuando el correo no existe
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('dummy_timing_protection_uts', BCRYPT_SALT_ROUNDS);

export const isValidRole = (role: unknown): role is UserRole =>
  typeof role === 'string' && (VALID_ROLES as readonly string[]).includes(role);

export interface AuthServiceOptions {
  jwtSecret?: string;
  jwtExpiresIn?: string;
}

export class AuthService {
  private readonly userRepository: UserRepository;
  private readonly auditRepository: AuditRepository;
  private readonly jwtSecretKey: Uint8Array;
  private readonly jwtExpiresIn: string;

  constructor(
    userRepository: UserRepository,
    auditRepository: AuditRepository,
    options?: AuthServiceOptions
  ) {
    this.userRepository = userRepository;
    this.auditRepository = auditRepository;
    this.jwtSecretKey = new TextEncoder().encode(options?.jwtSecret ?? env.JWT_SECRET);
    this.jwtExpiresIn = options?.jwtExpiresIn ?? env.JWT_EXPIRES_IN;
  }

  public async hashPassword(plainPassword: string): Promise<string> {
    return bcrypt.hash(plainPassword, BCRYPT_SALT_ROUNDS);
  }

  public async verifyPassword(plainPassword: string, storedHash: string): Promise<boolean> {
    if (
      !storedHash.startsWith('$2a$') &&
      !storedHash.startsWith('$2b$') &&
      !storedHash.startsWith('$2y$')
    ) {
      return false;
    }
    return bcrypt.compare(plainPassword, storedHash);
  }

  public async signAccessToken(payload: AuthUserPayload): Promise<string> {
    return new SignJWT({
      userId: payload.userId,
      email: payload.email,
      rol: payload.rol,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(payload.userId)
      .setIssuedAt()
      .setExpirationTime(this.jwtExpiresIn)
      .sign(this.jwtSecretKey);
  }

  public async verifyAccessToken(token: string): Promise<VerifiedTokenClaims> {
    let payload: Awaited<ReturnType<typeof jwtVerify>>['payload'];
    try {
      const result = await jwtVerify(token, this.jwtSecretKey, { algorithms: ['HS256'] });
      payload = result.payload;
    } catch (error) {
      if (error instanceof joseErrors.JWTExpired) {
        throw new AppError('La sesión ha expirado. Por favor inicia sesión nuevamente', 401);
      }
      throw new AppError('Token de autenticación inválido o malformado', 401);
    }

    const resolvedUserId =
      typeof payload.sub === 'string' && payload.sub
        ? payload.sub
        : typeof payload.userId === 'string' && payload.userId
          ? payload.userId
          : null;

    if (!resolvedUserId || typeof payload.email !== 'string' || !isValidRole(payload.rol)) {
      throw new AppError('Claims del token de autenticación inválidos', 401);
    }

    return {
      sub: resolvedUserId,
      userId: resolvedUserId,
      email: payload.email,
      rol: payload.rol,
      iat: payload.iat,
      exp: payload.exp,
    };
  }

  /**
   * CU05: Autenticación de administradores y subadministradores
   */
  public async login(dto: LoginDTO): Promise<AuthLoginResponse> {
    const user = await this.userRepository.findByEmailWithRole(dto.email);

    if (!user) {
      await bcrypt.compare(dto.password, DUMMY_PASSWORD_HASH);
      throw new AppError('Credenciales incorrectas', 401);
    }

    const passwordMatches = await this.verifyPassword(dto.password, user.passwordHash);
    if (!passwordMatches) {
      throw new AppError('Credenciales incorrectas', 401);
    }

    if (!user.estadoActivo) {
      throw new AppError('La cuenta de usuario se encuentra inactiva', 401);
    }

    const rol = user.rol.nombre;
    if (!isValidRole(rol)) {
      throw new AppError('Rol de usuario no autorizado', 403);
    }

    const token = await this.signAccessToken({ userId: user.id, email: user.email, rol });

    try {
      await this.auditRepository.logEvent({
        userId: user.id,
        accion: 'LOGIN',
        entidad: 'SESION',
        contenidoNuevo: { email: user.email, rol },
      });
    } catch (err) {
      console.error('Error registrando auditoría de LOGIN:', err);
    }

    return {
      token,
      tokenType: 'Bearer',
      expiresIn: this.jwtExpiresIn,
      user: {
        id: user.id,
        nombreCompleto: user.nombreCompleto,
        email: user.email,
        rol,
      },
    };
  }

  public async getAuthenticatedProfile(userId: string): Promise<AuthenticatedUserView> {
    const user = await this.userRepository.findByIdWithRole(userId);
    if (!user || !user.estadoActivo) {
      throw new AppError('Usuario no encontrado o inactivo', 401);
    }

    const rol = user.rol.nombre;
    if (!isValidRole(rol)) {
      throw new AppError('Rol de usuario no reconocido', 403);
    }

    return {
      id: user.id,
      nombreCompleto: user.nombreCompleto,
      email: user.email,
      rol,
      estadoActivo: user.estadoActivo,
    };
  }

  private toAdminUserView(user: {
    id: string;
    nombreCompleto: string;
    email: string;
    rolId: number;
    estadoActivo: boolean;
    createdAt: Date;
    updatedAt: Date;
    rol: { id: number; nombre: string };
  }): AdminUserView {
    if (!isValidRole(user.rol.nombre)) {
      throw new AppError('Rol de usuario no reconocido', 500);
    }
    return {
      id: user.id,
      nombreCompleto: user.nombreCompleto,
      email: user.email,
      rolId: user.rolId,
      rol: user.rol.nombre,
      estadoActivo: user.estadoActivo,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  private async resolveRole(input: {
    rol?: UserRole | undefined;
    rolId?: number | undefined;
  }): Promise<{ id: number; nombre: UserRole }> {
    if (input.rol !== undefined) {
      const role = await this.userRepository.findRoleByName(input.rol);
      if (!role) {
        throw new AppError('El rol especificado no existe', 400);
      }
      return { id: role.id, nombre: input.rol };
    }

    if (input.rolId !== undefined) {
      const role = await this.userRepository.findRoleById(input.rolId);
      if (!role) {
        throw new AppError('El rol especificado no existe', 400);
      }
      if (!isValidRole(role.nombre)) {
        throw new AppError('El rol especificado no es válido', 400);
      }
      return { id: role.id, nombre: role.nombre };
    }

    throw new AppError('Debe especificar un rol válido', 400);
  }

  /**
   * CU06: Catálogo de roles administrativos
   */
  public async listRoles(): Promise<RoleView[]> {
    return this.userRepository.findAllRoles();
  }

  /**
   * CU06: Listado y filtrado de cuentas administrativas
   */
  public async listUsers(query: ListUsersQueryDTO): Promise<ListUsersResult> {
    const { users, total, summary } = await this.userRepository.findManyWithFilters(query);
    const data = users.map((u) => this.toAdminUserView(u));
    return { total, count: data.length, summary, data };
  }

  /**
   * CU06: Creación de subadministradores / administradores (auditado en logs_user)
   */
  public async createSubadmin(dto: CreateUserDTO, actorUserId?: string): Promise<AdminUserView> {
    const existing = await this.userRepository.findByEmailWithRole(dto.email);
    if (existing) {
      throw new AppError('Ya existe un usuario con este correo electrónico', 409);
    }

    const resolvedRole = await this.resolveRole({ rol: dto.rol, rolId: dto.rolId });
    const passwordHash = await this.hashPassword(dto.password);

    const created = await this.userRepository.createUser({
      nombreCompleto: dto.nombreCompleto,
      email: dto.email,
      passwordHash,
      rolId: resolvedRole.id,
    });
    const view = this.toAdminUserView(created);

    await this.auditRepository.logEvent({
      userId: actorUserId ?? null,
      accion: 'CRUD_USER',
      entidad: 'USUARIOS',
      contenidoNuevo: {
        id: view.id,
        nombreCompleto: view.nombreCompleto,
        email: view.email,
        rolId: view.rolId,
        rol: view.rol,
        estadoActivo: view.estadoActivo,
      },
    });

    return view;
  }

  /**
   * CU06: Actualización de datos, rol, clave o estado (baja lógica) con auditoría
   */
  public async updateUser(
    targetUserId: string,
    dto: UpdateUserDTO,
    actorUserId: string
  ): Promise<AdminUserView> {
    const existing = await this.userRepository.findByIdWithRole(targetUserId);
    if (!existing) {
      throw new AppError('Usuario no encontrado', 404);
    }
    if (!isValidRole(existing.rol.nombre)) {
      throw new AppError('Rol actual del usuario no reconocido', 500);
    }
    const previousRole: UserRole = existing.rol.nombre;

    const roleRequested = dto.rol !== undefined || dto.rolId !== undefined;
    const targetRole = roleRequested
      ? await this.resolveRole({ rol: dto.rol, rolId: dto.rolId })
      : { id: existing.rolId, nombre: previousRole };

    const nextEstadoActivo = dto.estadoActivo !== undefined ? dto.estadoActivo : existing.estadoActivo;

    // Anti auto-bloqueo
    if (actorUserId === targetUserId) {
      if (dto.estadoActivo === false) {
        throw new AppError('No puedes desactivar tu propia cuenta de usuario', 400);
      }
      if (targetRole.nombre !== 'ADMINISTRADOR') {
        throw new AppError('No puedes cambiar tu propio rol a SUBADMINISTRADOR', 400);
      }
    }

    // Protección del último administrador activo
    if (
      previousRole === 'ADMINISTRADOR' &&
      existing.estadoActivo === true &&
      (nextEstadoActivo === false || targetRole.nombre !== 'ADMINISTRADOR')
    ) {
      const otherActiveAdmins = await this.userRepository.countActiveAdmins(targetUserId);
      if (otherActiveAdmins < 1) {
        throw new AppError(
          'No se puede desactivar o degradar al último administrador activo del sistema',
          400
        );
      }
    }

    const updateData: UpdateUserData = {};
    if (dto.nombreCompleto !== undefined) updateData.nombreCompleto = dto.nombreCompleto;
    if (roleRequested) updateData.rolId = targetRole.id;
    if (dto.estadoActivo !== undefined) updateData.estadoActivo = dto.estadoActivo;
    if (dto.password !== undefined) updateData.passwordHash = await this.hashPassword(dto.password);

    const updated = await this.userRepository.updateUser(targetUserId, updateData);
    const view = this.toAdminUserView(updated);

    await this.auditRepository.logEvent({
      userId: actorUserId,
      accion: 'CRUD_USER',
      entidad: 'USUARIOS',
      contenidoAnterior: {
        id: existing.id,
        nombreCompleto: existing.nombreCompleto,
        email: existing.email,
        rolId: existing.rolId,
        rol: previousRole,
        estadoActivo: existing.estadoActivo,
      },
      contenidoNuevo: {
        id: view.id,
        nombreCompleto: view.nombreCompleto,
        email: view.email,
        rolId: view.rolId,
        rol: view.rol,
        estadoActivo: view.estadoActivo,
        ...(dto.password !== undefined ? { passwordUpdated: true } : {}),
      },
    });

    return view;
  }

  /**
   * CU06 / PDG-86: Eliminación definitiva controlada de cuentas previamente inactivas.
   * Exclusivo para rol ADMINISTRADOR; impide auto-eliminación y conserva la auditoría en logs_user.
   */
  public async deleteUser(
    targetUserId: string,
    actorUserId: string
  ): Promise<{ id: string; email: string; nombreCompleto: string }> {
    if (actorUserId === targetUserId) {
      throw new AppError('No puedes eliminar tu propia cuenta de usuario', 400);
    }

    const existing = await this.userRepository.findByIdWithRole(targetUserId);
    if (!existing) {
      throw new AppError('Usuario no encontrado', 404);
    }

    if (existing.estadoActivo) {
      throw new AppError(
        'Solo se pueden eliminar cuentas que ya se encuentren inactivas. Desactiva primero el usuario antes de eliminarlo.',
        400
      );
    }

    const remainingActiveAdmins = await this.userRepository.countActiveAdmins(targetUserId);
    if (remainingActiveAdmins < 1) {
      throw new AppError(
        'Operación bloqueada: el sistema debe mantener al menos un administrador activo',
        400
      );
    }

    return this.userRepository.deleteInactiveUserWithAudit(
      targetUserId,
      {
        id: existing.id,
        nombreCompleto: existing.nombreCompleto,
        email: existing.email,
        rolId: existing.rolId,
        rol: existing.rol.nombre,
        estadoActivo: existing.estadoActivo,
      },
      actorUserId
    );
  }
}
