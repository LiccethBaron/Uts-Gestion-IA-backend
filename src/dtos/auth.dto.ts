import { z } from 'zod';

export const LoginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Debe ser un correo electrónico institucional válido'),
  password: z.string().min(6, 'La contraseña debe tener al menos 6 caracteres'),
});

export type LoginDTO = z.infer<typeof LoginSchema>;

export const PasswordStrengthSchema = z
  .string()
  .min(8, 'La contraseña debe tener al menos 8 caracteres')
  .max(128, 'La contraseña no puede exceder 128 caracteres')
  .regex(/[A-Z]/, 'La contraseña debe incluir al menos una letra mayúscula')
  .regex(/[a-z]/, 'La contraseña debe incluir al menos una letra minúscula')
  .regex(/[0-9]|[^A-Za-z0-9]/, 'La contraseña debe incluir al menos un número o carácter especial');

export const CreateUserSchema = z
  .object({
    nombreCompleto: z
      .string()
      .trim()
      .min(3, 'El nombre debe tener al menos 3 caracteres')
      .max(150, 'El nombre no puede exceder 150 caracteres'),
    email: z
      .string()
      .trim()
      .toLowerCase()
      .email('Correo no válido')
      .max(120, 'El correo no puede exceder 120 caracteres'),
    password: PasswordStrengthSchema,
    rol: z.enum(['ADMINISTRADOR', 'SUBADMINISTRADOR']).optional(),
    rolId: z.number().int().positive().optional(),
  })
  .refine((data) => data.rol !== undefined || data.rolId !== undefined, {
    message: 'Debe proporcionar rol o rolId',
    path: ['rol'],
  });

export type CreateUserDTO = z.infer<typeof CreateUserSchema>;

export const ListUsersQuerySchema = z.object({
  search: z
    .string()
    .trim()
    .optional()
    .transform((val) => (val && val.length > 0 ? val : undefined)),
  rol: z.enum(['ADMINISTRADOR', 'SUBADMINISTRADOR']).optional(),
  estadoActivo: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((val) => (val === undefined ? undefined : val === true || val === 'true')),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ListUsersQueryDTO = z.infer<typeof ListUsersQuerySchema>;

export const UpdateUserParamsSchema = z.object({
  id: z.string().uuid('ID de usuario inválido'),
});

export type UpdateUserParamsDTO = z.infer<typeof UpdateUserParamsSchema>;

export const UpdateUserSchema = z
  .object({
    nombreCompleto: z
      .string()
      .trim()
      .min(3, 'El nombre debe tener al menos 3 caracteres')
      .max(150, 'El nombre no puede exceder 150 caracteres')
      .optional(),
    rol: z.enum(['ADMINISTRADOR', 'SUBADMINISTRADOR']).optional(),
    rolId: z.number().int().positive().optional(),
    estadoActivo: z.boolean().optional(),
    password: PasswordStrengthSchema.optional(),
  })
  .refine(
    (data) =>
      data.nombreCompleto !== undefined ||
      data.rol !== undefined ||
      data.rolId !== undefined ||
      data.estadoActivo !== undefined ||
      data.password !== undefined,
    { message: 'Debe especificar al menos un campo para actualizar' }
  );

export type UpdateUserDTO = z.infer<typeof UpdateUserSchema>;
