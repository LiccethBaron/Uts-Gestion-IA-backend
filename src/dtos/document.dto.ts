import { z } from 'zod';

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optionalTrimmedString = (minLength: number, message: string) =>
  z.preprocess(emptyToUndefined, z.string().trim().min(minLength, message).optional());

const optionalFormatEnum = z.preprocess(
  emptyToUndefined,
  z.enum(['pdf', 'docx', 'xlsx', 'doc', 'xls']).optional()
);

const optionalYearSchema = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().min(1980).max(2100).optional()
);

const optionalNullableCodigoDocumental = z.preprocess(
  (value: unknown) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed === '' ? null : trimmed;
    }
    return value;
  },
  z
    .string()
    .max(100, 'El código documental no puede superar 100 caracteres')
    .nullable()
    .optional()
);

/**
 * Esquema para CU07: Modificar / actualizar metadatos y vínculo de archivo en Dropbox
 */
export const UpdateDocumentMetadataSchema = z.object({
  carpetaId: z.preprocess(
    emptyToUndefined,
    z.string().uuid('ID de carpeta inválido').optional()
  ),
  codigoDocumental: optionalNullableCodigoDocumental,
  nombre: optionalTrimmedString(3, 'El nombre debe tener al menos 3 caracteres'),
  descripcion: z.string().trim().optional(),
  tipo: z.string().trim().optional(),
  anio: optionalYearSchema,
  formato: optionalFormatEnum,
  dropboxFileId: optionalTrimmedString(3, 'El ID de archivo de Dropbox es inválido'),
  rutaCompleta: optionalTrimmedString(1, 'La ruta completa no puede estar vacía'),
  hashContenido: optionalTrimmedString(1, 'El hash de contenido no puede estar vacío'),
});

export type UpdateDocumentMetadataDTO = z.infer<typeof UpdateDocumentMetadataSchema>;

/**
 * Esquema para CU08: Crear / asociar documento con sus metadatos y archivo en Dropbox
 */
export const LinkDropboxFileSchema = z.object({
  carpetaId: z.string().uuid('ID de carpeta inválido'),
  codigoDocumental: optionalNullableCodigoDocumental,
  dropboxFileId: optionalTrimmedString(3, 'El ID de archivo de Dropbox es obligatorio'),
  nombre: z.string().trim().min(3, 'El nombre debe tener al menos 3 caracteres'),
  descripcion: z.string().trim().optional(),
  formato: optionalFormatEnum,
  tipo: z.string().trim().optional(),
  anio: optionalYearSchema,
  rutaCompleta: optionalTrimmedString(1, 'La ruta completa es obligatoria'),
  hashContenido: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .default('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  ),
});

export type LinkDropboxFileDTO = z.infer<typeof LinkDropboxFileSchema>;

/**
 * Esquemas para Gestión Administrativa de Carpetas en Dropbox y BD
 */
export const CreateFolderSchema = z.object({
  nombre: z
    .string()
    .trim()
    .min(1, 'El nombre de la carpeta es obligatorio')
    .max(255, 'El nombre de la carpeta no puede superar 255 caracteres')
    .refine((val) => !val.includes('/'), 'El nombre de la carpeta no debe contener "/"'),
  carpetaPadreId: z.preprocess(
    emptyToUndefined,
    z.string().uuid('ID de carpeta padre inválido').optional()
  ),
});

export type CreateFolderDTO = z.infer<typeof CreateFolderSchema>;

export const UpdateFolderSchema = z.object({
  nombre: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .min(1, 'El nombre de la carpeta no puede estar vacío')
      .max(255, 'El nombre de la carpeta no puede superar 255 caracteres')
      .refine((val) => !val.includes('/'), 'El nombre de la carpeta no debe contener "/"')
      .optional()
  ),
  carpetaPadreId: z.preprocess(
    emptyToUndefined,
    z.string().uuid('ID de carpeta padre inválido').optional()
  ),
});

export type UpdateFolderDTO = z.infer<typeof UpdateFolderSchema>;

/**
 * Esquema para CU09: Consultar historial de auditoría y cambios
 */
export const AuditLogQuerySchema = z.object({
  accion: z
    .enum(['BUSQUEDA', 'DESCARGA', 'CRUD_DOC', 'CRUD_USER', 'LOGIN', 'REINDEXAR'])
    .optional(),
  entidad: z
    .enum(['DOCUMENTOS', 'DOCUMENTO', 'SESION', 'METADATOS', 'CARPETAS', 'USUARIOS'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export type AuditLogQueryDTO = z.infer<typeof AuditLogQuerySchema>;

const optionalLowercaseFormatEnum = z.preprocess((value: unknown) => {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  return normalized === '' ? undefined : normalized;
}, z.enum(['pdf', 'docx', 'xlsx', 'doc', 'xls']).optional());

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

/**
 * Esquema para validar parámetro `:id` UUID en rutas de documentos
 */
export const DocumentIdParamSchema = z.object({
  id: z.string().uuid('Identificador de documento inválido (debe ser UUID)'),
});

export type DocumentIdParamDTO = z.infer<typeof DocumentIdParamSchema>;

/**
 * Esquema para validar parámetro `:id` UUID en rutas de carpetas
 */
export const FolderIdParamSchema = z.object({
  id: z.string().uuid('Identificador de carpeta inválido (debe ser UUID)'),
});

export type FolderIdParamDTO = z.infer<typeof FolderIdParamSchema>;

/**
 * Esquema para PDG-45: Listar documentos administrativos con búsqueda, filtros y paginación
 */
export const ListDocumentsQuerySchema = z.object({
  q: optionalTrimmedString(1, 'El término de búsqueda no puede estar vacío'),
  search: optionalTrimmedString(1, 'El término de búsqueda no puede estar vacío'),
  carpetaId: z.preprocess(
    emptyToUndefined,
    z.string().uuid('ID de carpeta inválido').optional()
  ),
  includeSubfolders: optionalBooleanFlag,
  tipo: optionalTrimmedString(1, 'El tipo documental no puede estar vacío'),
  formato: optionalLowercaseFormatEnum,
  anio: optionalYearSchema,
  estadoExtraccion: z.preprocess(
    emptyToUndefined,
    z.enum(['RECONOCIDO', 'VECTORIZADO', 'DESCONOCIDO', 'REINDEXAR']).optional()
  ),
  page: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).optional()),
  limit: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(100).default(20)),
  offset: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).optional()),
  sortBy: z.preprocess(
    emptyToUndefined,
    z
      .enum([
        'createdAt',
        'updatedAt',
        'nombre',
        'codigoDocumental',
        'anio',
        'fechaModificacionDropbox',
      ])
      .default('createdAt')
  ),
  sortOrder: z.preprocess(emptyToUndefined, z.enum(['asc', 'desc']).default('desc')),
});

export type ListDocumentsQueryDTO = z.infer<typeof ListDocumentsQuerySchema>;

/**
 * Esquema opcional de confirmación en query para PDG-48 (`DELETE /api/documents/:id`)
 * Si el cliente envía `confirmCodigo` o `confirmNombre`, el servidor exige coincidencia exacta.
 */
export const DeleteDocumentQuerySchema = z.object({
  confirmCodigo: optionalTrimmedString(1, 'El código de confirmación no puede estar vacío'),
  confirmNombre: optionalTrimmedString(1, 'El nombre de confirmación no puede estar vacío'),
});

export type DeleteDocumentQueryDTO = z.infer<typeof DeleteDocumentQuerySchema>;
