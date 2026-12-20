import { z } from 'zod';

try {
  process.loadEnvFile();
} catch {
  // Permite continuar si el archivo .env no existe (ej. variables inyectadas en despliegue)
}

const DEFAULT_JWT_SECRET = 'dev_jwt_secret_change_me_in_prod';

const EnvSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(4173),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    CORS_ORIGIN: z.string().default('http://localhost:3000'),
    DATABASE_URL: z.string().default('postgresql://uts_app_user:pass@localhost:5432/uts_documental'),
    JWT_SECRET: z.string().min(1).default(DEFAULT_JWT_SECRET),
    JWT_EXPIRES_IN: z
      .string()
      .regex(
        /^\d+\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i,
        'Formato inválido para JWT_EXPIRES_IN (ej: 8h, 30m, 7d)'
      )
      .default('8h'),
    CRON_SECRET: z.string().default('uts_pg_cron_internal_secret_key_2026'),
    DROPBOX_CLIENT_ID: z.string().optional(),
    DROPBOX_CLIENT_SECRET: z.string().optional(),
    DROPBOX_REFRESH_TOKEN: z.string().optional(),
    DROPBOX_ACCESS_TOKEN: z.string().optional(),
    DROPBOX_FOLDER_PATH: z.string().default('/BASE_DOCUMENTAL'),
    GEMINI_API_KEY: z
      .string()
      .optional()
      .transform((val) => {
        const trimmed = val?.trim();
        return trimmed && trimmed.length > 0 ? trimmed : undefined;
      }),
    EMBEDDING_MODEL: z
      .string()
      .default('gemini-embedding-001')
      .transform((val) => val.trim().replace(/^models\//, '') || 'gemini-embedding-001')
      .pipe(z.enum(['gemini-embedding-001', 'text-embedding-004'])),
    EMBEDDING_DIMENSION: z.coerce.number().int().positive().default(768),
    SIMILARITY_THRESHOLD: z.coerce.number().min(0).max(1).default(0.6),
  })
  .superRefine((val, ctx) => {
    if (
      val.NODE_ENV === 'production' &&
      (val.JWT_SECRET === DEFAULT_JWT_SECRET || val.JWT_SECRET.length < 32)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'En producción JWT_SECRET debe ser distinto al valor por defecto y tener al menos 32 caracteres',
      });
    }
  });

export const env = EnvSchema.parse(process.env);
