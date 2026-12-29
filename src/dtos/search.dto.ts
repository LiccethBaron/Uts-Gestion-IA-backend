import { z } from 'zod';

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optionalTrimmedString = (
  minLength: number,
  minMessage: string,
  maxLength?: number,
  maxMessage?: string
) => {
  let schema = z.string().trim().min(minLength, minMessage);
  if (maxLength !== undefined) {
    schema = schema.max(
      maxLength,
      maxMessage ?? `El campo no puede superar los ${maxLength} caracteres`
    );
  }
  return z.preprocess(emptyToUndefined, schema.optional());
};

const optionalLowercaseFormatEnum = z.preprocess((value: unknown) => {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  return normalized === '' ? undefined : normalized;
}, z.enum(['pdf', 'docx', 'xlsx', 'doc', 'xls']).optional());

const optionalSearchModeEnum = z.preprocess((value: unknown) => {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  return normalized === '' ? undefined : normalized;
}, z.enum(['semantico', 'convencional', 'hibrido']).default('hibrido'));

const optionalBooleanFlag = z.preprocess((value: unknown) => {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return value;
}, z.boolean().default(false));

export const SearchQuerySchema = z
  .object({
    q: optionalTrimmedString(
      2,
      'La consulta debe tener al menos 2 caracteres',
      300,
      'La consulta no puede superar los 300 caracteres'
    ),
    modo: optionalSearchModeEnum,
    carpetaId: z.preprocess(
      emptyToUndefined,
      z.string().uuid('ID de carpeta inválido').optional()
    ),
    includeSubfolders: optionalBooleanFlag,
    tipo: optionalTrimmedString(
      1,
      'El tipo documental no puede estar vacío',
      100,
      'El tipo documental no puede superar los 100 caracteres'
    ),
    formato: optionalLowercaseFormatEnum,
    anio: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1980).max(2100).optional()
    ),
    page: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).optional()),
    limit: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(50).default(10)),
    offset: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).optional()),
  })
  .superRefine((data, ctx) => {
    const hasCriteria = Boolean(
      data.q ||
        data.carpetaId ||
        data.tipo ||
        data.formato ||
        data.anio !== undefined
    );

    // En modo convencional se permite navegar la raíz de carpetas tipo Dropbox sin consulta ni filtros previos
    if (!hasCriteria && data.modo !== 'convencional') {
      ctx.addIssue({
        code: 'custom',
        path: ['q'],
        message:
          'Debe proporcionar una consulta de texto (q) o al menos un filtro (carpetaId, tipo, formato o anio)',
      });
    }
  });

export type SearchQueryDTO = z.infer<typeof SearchQuerySchema>;
