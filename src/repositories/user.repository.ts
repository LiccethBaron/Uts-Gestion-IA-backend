import { type Prisma, type PrismaClient } from '@prisma/client';
import { type UserRole } from '../types/auth.types.js';

// Proyección segura: jamás incluye passwordHash
const SAFE_USER_SELECT = {
  id: true,
  nombreCompleto: true,
  email: true,
  rolId: true,
  estadoActivo: true,
  createdAt: true,
  updatedAt: true,
  rol: {
    select: {
      id: true,
      nombre: true,
    },
  },
} as const;

export interface CreateUserData {
  nombreCompleto: string;
  email: string;
  passwordHash: string;
  rolId: number;
}

export interface UpdateUserData {
  nombreCompleto?: string;
  rolId?: number;
  estadoActivo?: boolean;
  passwordHash?: string;
}

export interface FindUsersFilters {
  search?: string | undefined;
  rol?: UserRole | undefined;
  estadoActivo?: boolean | undefined;
  limit: number;
  offset: number;
}

export class UserRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findByEmailWithRole(email: string) {
    return this.prisma.usuario.findUnique({
      where: { email },
      include: { rol: true },
    });
  }

  public async findByIdWithRole(id: string) {
    return this.prisma.usuario.findUnique({
      where: { id },
      include: { rol: true },
    });
  }

  public async findRoleById(id: number) {
    return this.prisma.role.findUnique({ where: { id } });
  }

  public async findRoleByName(nombre: UserRole) {
    return this.prisma.role.findUnique({ where: { nombre } });
  }

  public async findAllRoles() {
    return this.prisma.role.findMany({
      orderBy: { id: 'asc' },
      select: { id: true, nombre: true, descripcion: true },
    });
  }

  public async createUser(data: CreateUserData) {
    return this.prisma.usuario.create({
      data: {
        nombreCompleto: data.nombreCompleto,
        email: data.email,
        passwordHash: data.passwordHash,
        rolId: data.rolId,
      },
      select: SAFE_USER_SELECT,
    });
  }

  public async findManyWithFilters(filters: FindUsersFilters) {
    const where: Prisma.UsuarioWhereInput = {};

    if (filters.search) {
      where.OR = [
        { nombreCompleto: { contains: filters.search, mode: 'insensitive' } },
        { email: { contains: filters.search, mode: 'insensitive' } },
      ];
    }
    if (filters.rol) {
      where.rol = { nombre: filters.rol };
    }
    if (filters.estadoActivo !== undefined) {
      where.estadoActivo = filters.estadoActivo;
    }

    const [users, total, summaryTotal, activos, administradores, subadministradores] =
      await Promise.all([
        this.prisma.usuario.findMany({
          where,
          select: SAFE_USER_SELECT,
          orderBy: { createdAt: 'desc' },
          take: filters.limit,
          skip: filters.offset,
        }),
        this.prisma.usuario.count({ where }),
        this.prisma.usuario.count(),
        this.prisma.usuario.count({ where: { estadoActivo: true } }),
        this.prisma.usuario.count({ where: { rol: { nombre: 'ADMINISTRADOR' } } }),
        this.prisma.usuario.count({ where: { rol: { nombre: 'SUBADMINISTRADOR' } } }),
      ]);

    return {
      users,
      total,
      summary: {
        total: summaryTotal,
        activos,
        inactivos: summaryTotal - activos,
        administradores,
        subadministradores,
      },
    };
  }

  public async updateUser(id: string, data: UpdateUserData) {
    return this.prisma.usuario.update({
      where: { id },
      data,
      select: SAFE_USER_SELECT,
    });
  }

  public async countActiveAdmins(excludeUserId?: string): Promise<number> {
    return this.prisma.usuario.count({
      where: {
        estadoActivo: true,
        rol: { nombre: 'ADMINISTRADOR' },
        ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
      },
    });
  }

  /**
   * PDG-86: Elimina una cuenta previamente desactivada registrando auditoría inmutable
   * en `logs_user` dentro de una transacción (PostgreSQL aplica ON DELETE SET NULL
   * sobre los logs históricos del usuario eliminado).
   */
  public async deleteInactiveUserWithAudit(
    id: string,
    previousSnapshot: Prisma.InputJsonValue,
    actorUserId: string
  ): Promise<{ id: string; email: string; nombreCompleto: string }> {
    return this.prisma.$transaction(async (tx) => {
      await tx.logUser.create({
        data: {
          userId: actorUserId,
          accion: 'CRUD_USER',
          entidad: 'USUARIOS',
          contenidoAnterior: previousSnapshot,
          contenidoNuevo: {
            eliminado: true,
            usuarioIdEliminado: id,
          },
        },
      });

      return tx.usuario.delete({
        where: { id },
        select: {
          id: true,
          email: true,
          nombreCompleto: true,
        },
      });
    });
  }
}
