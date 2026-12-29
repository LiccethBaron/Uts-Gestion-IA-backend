import { z } from 'zod';

try {
  process.loadEnvFile();
} catch {
  // Permite continuar si el archivo .env no existe (ej. variables inyectadas en despliegue)
}

const DEFAULT_JWT_SECRET = 'dev_jwt_secret_change_me_in_prod';
const LEGACY_INSECURE_CRON_SECRET = 'uts_pg_cron_internal_secret_key_2026';

const emptyToUndefined = (val: unknown): unknown => {
  if (typeof val === 'string' && val.trim() === '') {
    return undefined;
  }
  return val;
};

const EnvSchema = z
  .object({
    PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(4173)),
    NODE_ENV: z.preprocess(
      emptyToUndefined,
      z.enum(['development', 'production', 'test']).default('development')
    ),
    CORS_ORIGIN: z.preprocess(emptyToUndefined, z.string().default('http://localhost:3000')),
    DATABASE_URL: z.preprocess(
      emptyToUndefined,
      z.string().default('postgresql://uts_app_user:pass@localhost:5432/uts_documental')
    ),
    JWT_SECRET: z.preprocess(emptyToUndefined, z.string().min(1).default(DEFAULT_JWT_SECRET)),
    JWT_EXPIRES_IN: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(
          /^\d+\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i,
          'Formato inválido para JWT_EXPIRES_IN (ej: 8h, 30m, 7d)'
        )
        .default('8h')
    ),
    CRON_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
    DROPBOX_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
    DROPBOX_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
    DROPBOX_REFRESH_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
    DROPBOX_ACCESS_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
    DROPBOX_FOLDER_PATH: z.preprocess(emptyToUndefined, z.string().default('/BASE_DOCUMENTAL')),
    GEMINI_API_KEY: z
      .string()
      .optional()
      .transform((val) => {
        const trimmed = val?.trim();
        return trimmed && trimmed.length > 0 ? trimmed : undefined;
      }),
    EMBEDDING_MODEL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .default('gemini-embedding-001')
        .transform((val) => val.trim().replace(/^models\//, '') || 'gemini-embedding-001')
        .pipe(z.enum(['gemini-embedding-001', 'text-embedding-004']))
    ),
    EMBEDDING_DIMENSION: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().positive().default(768)
    ),
    SIMILARITY_THRESHOLD: z.preprocess(
      emptyToUndefined,
      z.coerce.number().min(0).max(1).default(0.6)
    ),
  })
  .superRefine((val, ctx) => {
    if (
      val.NODE_ENV === 'production' &&
      (val.JWT_SECRET === DEFAULT_JWT_SECRET || val.JWT_SECRET.length < 32)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message:
          'En producción JWT_SECRET debe ser distinto al valor por defecto y tener al menos 32 caracteres',
      });
    }

    if (
      val.NODE_ENV === 'production' &&
      val.CRON_SECRET !== undefined &&
      (val.CRON_SECRET === LEGACY_INSECURE_CRON_SECRET || val.CRON_SECRET.length < 32)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['CRON_SECRET'],
        message:
          'En producción CRON_SECRET debe ser distinto al valor por defecto inseguro y tener al menos 32 caracteres',
      });
    }
  });

const parsedEnv = EnvSchema.safeParse(process.env);

if (!parsedEnv.success) {
  const details = parsedEnv.error.issues
    .map((issue) => `${issue.path.join('.') || 'ENV'}: ${issue.message}`)
    .join('; ');
  console.error(`[UTS-BACKEND] Error de configuración en variables de entorno: ${details}`);
  throw new Error(`Error de configuración en variables de entorno: ${details}`);
}

export const env = parsedEnv.data;
