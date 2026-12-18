export type UserRole = 'ADMINISTRADOR' | 'SUBADMINISTRADOR';

export interface AuthUserPayload {
  userId: string;
  email: string;
  rol: UserRole;
}

export interface VerifiedTokenClaims extends AuthUserPayload {
  sub: string;
  iat?: number;
  exp?: number;
}

export interface AuthenticatedUserView {
  id: string;
  nombreCompleto: string;
  email: string;
  rol: UserRole;
  estadoActivo: boolean;
}

export interface RoleView {
  id: number;
  nombre: string;
  descripcion: string | null;
}

export interface AdminUserView {
  id: string;
  nombreCompleto: string;
  email: string;
  rolId: number;
  rol: UserRole;
  estadoActivo: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface UsersSummary {
  total: number;
  activos: number;
  inactivos: number;
  administradores: number;
  subadministradores: number;
}

export interface ListUsersResult {
  total: number;
  count: number;
  summary: UsersSummary;
  data: AdminUserView[];
}

export interface AuthLoginResponse {
  token: string;
  tokenType: 'Bearer';
  expiresIn: string;
  user: {
    id: string;
    nombreCompleto: string;
    email: string;
    rol: UserRole;
  };
}
