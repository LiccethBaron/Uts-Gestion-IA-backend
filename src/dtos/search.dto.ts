import { z } from 'zod';

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const normalizedOptionalLowercase = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  return normalized === '' ? undefined : normalized;
};

export const SearchQuerySchema = z.object({
  q: z.string().trim().min(2, 'La consulta debe tener al menos 2 caracteres'),
  modo: z.preprocess(
    normalizedOptionalLowercase,
    z.enum(['semantico', 'convencional']).default('semantico')
  ),
  carpetaId: z.preprocess(
    emptyToUndefined,
    z.string().uuid('ID de carpeta inválido').optional()
  ),
  tipo: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  formato: z.preprocess(
    normalizedOptionalLowercase,
    z.enum(['pdf', 'docx', 'xlsx', 'doc', 'xls']).optional()
  ),
  anio: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1980).max(2100).optional()
  ),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  offset: z.coerce.number().int().min(0).default(0),
});

export type SearchQueryDTO = z.infer<typeof SearchQuerySchema>;
