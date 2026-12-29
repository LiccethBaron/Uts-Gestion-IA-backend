import crypto from 'crypto';
import path from 'path';
import { type Request, type Response, type NextFunction } from 'express';
import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';
import { resolveSafeDropboxPath, type DropboxService } from '../services/dropbox.service.js';
import { type DocumentRepository } from '../repositories/document.repository.js';
import { type IndexDocumentResult, type SyncService } from '../services/sync.service.js';
import {
  type UpdateDocumentMetadataDTO,
  type LinkDropboxFileDTO,
  type CreateFolderDTO,
  type UpdateFolderDTO,
  type ListDocumentsQueryDTO,
  type DeleteDocumentQueryDTO,
} from '../dtos/document.dto.js';
import { type DocumentFormat } from '../types/search.types.js';

const VALID_FORMATS: readonly DocumentFormat[] = ['pdf', 'docx', 'xlsx', 'doc', 'xls'];
const DEFAULT_CONTENT_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const isDocumentFormat = (ext: string): ext is DocumentFormat =>
  (VALID_FORMATS as readonly string[]).includes(ext);

const normalizeDropboxPath = (folderPath: string, fileNameOrCustomPath: string): string => {
  const trimmed = fileNameOrCustomPath.trim();
  const cleanFolder = folderPath.replace(/\/+$/, '');
  const candidate = trimmed.startsWith('/') ? trimmed : `${cleanFolder}/${trimmed}`;
  return resolveSafeDropboxPath(env.DROPBOX_FOLDER_PATH, candidate, { allowRoot: false });
};

export class DocumentController {
  private static readonly FOLDERS_SYNC_TTL_MS = 3 * 60 * 1000; // 3 minutos
  private static readonly INLINE_INDEX_WAIT_MS = 5000; // Local: espera máxima inline antes de pasar a segundo plano
  private static readonly VERCEL_CREATE_INDEX_BUDGET_MS = 18000; // Vercel: presupuesto acotado al crear/reemplazar
  private static readonly VERCEL_REINDEX_BUDGET_MS = 42000; // Vercel: presupuesto seguro en /reindex (< 60 s)
  private readonly dropboxService: DropboxService;
  private readonly documentRepository: DocumentRepository;
  private readonly syncService: SyncService;
  private lastFoldersSyncAt = 0;

  constructor(
    dropboxService: DropboxService,
    documentRepository: DocumentRepository,
    syncService: SyncService
  ) {
    this.dropboxService = dropboxService;
    this.documentRepository = documentRepository;
    this.syncService = syncService;
  }

  /**
   * Ejecuta la indexación/vectorización con comportamiento seguro según el runtime:
   * - En Vercel Serverless: usa presupuesto de tiempo acotado (`VERCEL_CREATE_INDEX_BUDGET_MS`)
   *   antes de responder (evitando que Vercel congele tareas en segundo plano) y guarda avance parcial
   *   reanudable en estado `REINDEXAR` si el archivo golpea cuota 429 o el presupuesto.
   * - En servidor local: espera `INLINE_INDEX_WAIT_MS` y continúa en segundo plano si toma más tiempo.
   */
  private async triggerIndexingWithBoundedWait(
    documentoId: string,
    options: {
      buffer?: Buffer;
      userId: string;
      trigger: 'UPLOAD_CREATE' | 'UPLOAD_REPLACE';
    }
  ): Promise<{ result?: IndexDocumentResult; runningInBackground: boolean }> {
    const safeBuffer = options.buffer ? Buffer.from(options.buffer) : undefined;

    if (process.env.VERCEL) {
      try {
        const result = await this.syncService.indexDocument(documentoId, {
          buffer: safeBuffer,
          userId: options.userId,
          recordAudit: true,
          trigger: options.trigger,
          timeBudgetMs: DocumentController.VERCEL_CREATE_INDEX_BUDGET_MS,
        });
        return { result, runningInBackground: false };
      } catch (indexError: unknown) {
        console.error(
          `Error inesperado al indexar documento en Vercel (${options.trigger}, id=${documentoId}):`,
          indexError
        );
        return { runningInBackground: false };
      }
    }

    const indexingPromise: Promise<IndexDocumentResult | undefined> = this.syncService
      .indexDocument(documentoId, {
        buffer: safeBuffer,
        userId: options.userId,
        recordAudit: true,
        trigger: options.trigger,
      })
      .catch((indexError: unknown) => {
        console.error(
          `Error inesperado al indexar documento (${options.trigger}, id=${documentoId}):`,
          indexError
        );
        return undefined;
      });

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('TIMEOUT'), DocumentController.INLINE_INDEX_WAIT_MS);
    });

    try {
      const winner = await Promise.race([indexingPromise, timeoutPromise]);
      if (winner === 'TIMEOUT') {
        return { runningInBackground: true };
      }
      return { result: winner, runningInBackground: false };
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private getParamId(req: Request): string {
    const rawId = req.params.id;
    if (typeof rawId === 'string') return rawId;
    if (Array.isArray(rawId) && rawId.length > 0) return rawId[0];
    throw new AppError('Identificador de documento no proporcionado', 400);
  }

  private resolveFormatFromName(
    fileNameOrPath: string,
    explicitFormat?: DocumentFormat
  ): DocumentFormat {
    if (explicitFormat) {
      return explicitFormat;
    }
    const ext = path.extname(fileNameOrPath).replace('.', '').toLowerCase();
    if (!isDocumentFormat(ext)) {
      throw new AppError('Formato de archivo no soportado (use pdf, docx, doc, xlsx o xls)', 400);
    }
    return ext;
  }

  private async prepareAndUploadFile(
    file: Express.Multer.File,
    folderPath: string,
    explicitFormat?: DocumentFormat,
    customRutaCompleta?: string,
    excludeDocId?: string
  ) {
    const formato = this.resolveFormatFromName(file.originalname, explicitFormat);
    const hashContenido = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const targetPath = customRutaCompleta
      ? normalizeDropboxPath(folderPath, customRutaCompleta)
      : normalizeDropboxPath(folderPath, file.originalname);

    const existingByPath = await this.documentRepository.findByRutaCompleta(targetPath);
    if (existingByPath && existingByPath.id !== excludeDocId) {
      throw new AppError('Ya existe otro documento registrado en esta ruta de Dropbox', 409);
    }

    const uploaded = await this.dropboxService.uploadFile(targetPath, file.buffer);
    return { formato, hashContenido, uploaded };
  }

  /**
   * Resuelve automáticamente desde Dropbox (`files/get_metadata`) el `dropboxFileId`,
   * `rutaCompleta` canónica, `formato`, `hashContenido` y `fechaModificacionDropbox`
   * a partir únicamente de la ruta o nombre del archivo en la carpeta seleccionada.
   */
  private async resolveExistingDropboxFile(
    folderPath: string,
    rutaCompleta: string,
    explicitFormat?: DocumentFormat
  ) {
    const normalizedPath = normalizeDropboxPath(folderPath, rutaCompleta);
    const metadata = await this.dropboxService.getFileMetadataByPath(normalizedPath);
    const formato = this.resolveFormatFromName(metadata.name, explicitFormat);
    const hashContenido = metadata.contentHash ?? DEFAULT_CONTENT_HASH;

    return {
      dropboxFileId: metadata.id,
      rutaCompleta: metadata.pathDisplay,
      formato,
      hashContenido,
      fechaModificacionDropbox: metadata.serverModified,
    };
  }

  /**
   * Lista las carpetas institucionales sincronizando toda la jerarquía de subcarpetas
   * de Dropbox (/BASE_DOCUMENTAL). Soporta `?parentId=<uuid>` y `?refresh=true`.
   */
  public getFolders = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parentId =
        typeof req.query.parentId === 'string' && req.query.parentId.trim() !== ''
          ? req.query.parentId.trim()
          : undefined;
      const forceRefresh = req.query.refresh === 'true';

      let folders = await this.documentRepository.findFolders(parentId);
      const cacheExpired =
        Date.now() - this.lastFoldersSyncAt > DocumentController.FOLDERS_SYNC_TTL_MS;
      const needsInitialSync = !parentId && folders.length <= 1;

      if (forceRefresh || cacheExpired || needsInitialSync) {
        try {
          const remoteFolders = await this.dropboxService.listFolders(undefined, true);
          if (remoteFolders.length > 0) {
            folders = await this.documentRepository.syncSubfoldersFromDropbox(
              env.DROPBOX_FOLDER_PATH,
              remoteFolders,
              parentId
            );
            this.lastFoldersSyncAt = Date.now();
          }
        } catch (syncError) {
          console.warn(
            'No se pudieron sincronizar subcarpetas desde Dropbox, usando caché BD:',
            syncError
          );
        }
      }

      res.status(200).json({
        success: true,
        count: folders.length,
        data: folders,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * Lista los archivos reales en Dropbox dentro de una carpeta registrada en BD
   * (y sus subcarpetas directas), indicando con `yaVinculado` si ya tienen un registro en `documentos`.
   * Soporta `?recursive=true` para listar también archivos dentro de subcarpetas anidadas.
   */
  public getFolderDropboxFiles = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const folderId = this.getParamId(req);
      const recursive = req.query.recursive === 'true';

      const folder = await this.documentRepository.findFolderById(folderId);
      if (!folder) {
        throw new AppError('Carpeta no encontrada', 404);
      }

      const [files, subcarpetas] = await Promise.all([
        this.dropboxService.listFilesInFolder(folder.rutaCompleta, recursive),
        this.documentRepository.findFolders(folder.id),
      ]);

      const linkedIds = await this.documentRepository.findLinkedDropboxFileIds(
        files.map((file) => file.id)
      );

      const data = files.map((file) => ({
        ...file,
        yaVinculado: linkedIds.has(file.id),
      }));

      res.status(200).json({
        success: true,
        folder: {
          id: folder.id,
          carpetaPadreId: folder.carpetaPadreId,
          nombre: folder.nombre,
          rutaCompleta: folder.rutaCompleta,
        },
        subcarpetas,
        count: data.length,
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * Obtiene el detalle de una carpeta por ID junto con sus subcarpetas directas y conteos.
   */
  public getFolderById = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const folderId = this.getParamId(req);
      const folder = await this.documentRepository.findFolderById(folderId);
      if (!folder) {
        throw new AppError('Carpeta no encontrada', 404);
      }

      const subcarpetas = await this.documentRepository.findFolders(folder.id);

      res.status(200).json({
        success: true,
        data: {
          id: folder.id,
          carpetaPadreId: folder.carpetaPadreId,
          dropboxId: folder.dropboxId,
          nombre: folder.nombre,
          rutaCompleta: folder.rutaCompleta,
          createdAt: folder.createdAt,
          totalSubcarpetas: folder._count.subcarpetas,
          totalDocumentos: folder._count.documentos,
          subcarpetas,
        },
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * Crea una nueva carpeta en Dropbox (`files/create_folder_v2`) y la registra en PostgreSQL con auditoría.
   */
  public createFolder = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = req.body as CreateFolderDTO;
      const userId = req.user?.userId;
      if (!userId) throw new AppError('No autenticado', 401);

      const parentFolder = data.carpetaPadreId
        ? await this.documentRepository.findFolderById(data.carpetaPadreId)
        : await this.documentRepository.findFolderByPath(env.DROPBOX_FOLDER_PATH);

      if (data.carpetaPadreId && !parentFolder) {
        throw new AppError('Carpeta padre no encontrada', 404);
      }

      const baseParentPath = (parentFolder?.rutaCompleta ?? env.DROPBOX_FOLDER_PATH).replace(
        /\/+$/,
        ''
      );
      const targetPath = `${baseParentPath}/${data.nombre}`;

      const existing = await this.documentRepository.findFolderByPath(targetPath);
      if (existing) {
        throw new AppError('Ya existe una carpeta registrada en esa ruta', 409);
      }

      const dropboxFolder = await this.dropboxService.createFolder(targetPath);
      const created = await this.documentRepository.createFolderWithAudit(
        {
          carpetaPadreId: parentFolder?.id ?? null,
          dropboxId: dropboxFolder.id,
          nombre: dropboxFolder.name,
          rutaCompleta: dropboxFolder.pathDisplay,
        },
        userId
      );
      this.lastFoldersSyncAt = Date.now();

      res.status(201).json({
        success: true,
        message: 'Carpeta creada en Dropbox y registrada exitosamente',
        data: created,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * Renombra o mueve una carpeta en Dropbox (`files/move_v2`) y actualiza su ruta
   * (y las rutas de sus subcarpetas y documentos hijos) en PostgreSQL.
   */
  public updateFolder = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const id = this.getParamId(req);
      const data = req.body as UpdateFolderDTO;
      const userId = req.user?.userId;
      if (!userId) throw new AppError('No autenticado', 401);

      const previous = await this.documentRepository.findFolderById(id);
      if (!previous) {
        throw new AppError('Carpeta no encontrada', 404);
      }

      const rootPath = env.DROPBOX_FOLDER_PATH.replace(/\/+$/, '').toLowerCase();
      if (previous.rutaCompleta.replace(/\/+$/, '').toLowerCase() === rootPath) {
        throw new AppError('No se puede renombrar ni mover la carpeta raíz institucional', 400);
      }

      let parentFolder = previous.carpetaPadreId
        ? await this.documentRepository.findFolderById(previous.carpetaPadreId)
        : await this.documentRepository.findFolderByPath(env.DROPBOX_FOLDER_PATH);

      if (data.carpetaPadreId && data.carpetaPadreId !== previous.carpetaPadreId) {
        if (data.carpetaPadreId === id) {
          throw new AppError('Una carpeta no puede ser su propia carpeta padre', 400);
        }
        const targetParent = await this.documentRepository.findFolderById(data.carpetaPadreId);
        if (!targetParent) {
          throw new AppError('Carpeta padre destino no encontrada', 404);
        }
        if (
          targetParent.rutaCompleta
            .toLowerCase()
            .startsWith(`${previous.rutaCompleta.replace(/\/+$/, '').toLowerCase()}/`)
        ) {
          throw new AppError(
            'No se puede mover una carpeta dentro de una de sus propias subcarpetas',
            400
          );
        }
        parentFolder = targetParent;
      }

      let newNombre = data.nombre ?? previous.nombre;
      const parentPath = (parentFolder?.rutaCompleta ?? env.DROPBOX_FOLDER_PATH).replace(
        /\/+$/,
        ''
      );
      let newRutaCompleta = `${parentPath}/${newNombre}`;

      if (newRutaCompleta.toLowerCase() !== previous.rutaCompleta.toLowerCase()) {
        const conflict = await this.documentRepository.findFolderByPath(newRutaCompleta);
        if (conflict && conflict.id !== id) {
          throw new AppError('Ya existe otra carpeta registrada en la ruta destino', 409);
        }

        const moved = await this.dropboxService.moveFolder(previous.rutaCompleta, newRutaCompleta);
        newNombre = moved.name;
        newRutaCompleta = moved.pathDisplay;
      }

      const updated = await this.documentRepository.updateFolderWithAudit(
        id,
        {
          nombre: newNombre,
          carpetaPadreId: parentFolder?.id ?? previous.carpetaPadreId,
          oldRutaCompleta: previous.rutaCompleta,
          newRutaCompleta,
        },
        previous as unknown as Record<string, unknown>,
        userId
      );
      this.lastFoldersSyncAt = Date.now();

      res.status(200).json({
        success: true,
        message: 'Carpeta actualizada en Dropbox y base de datos correctamente',
        data: updated,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * Elimina físicamente una carpeta en Dropbox (`files/delete_v2`) y en PostgreSQL con auditoría.
   */
  public deleteFolder = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const id = this.getParamId(req);
      const userId = req.user?.userId;
      if (!userId) throw new AppError('No autenticado', 401);

      const folder = await this.documentRepository.findFolderById(id);
      if (!folder) {
        throw new AppError('Carpeta no encontrada', 404);
      }

      const rootPath = env.DROPBOX_FOLDER_PATH.replace(/\/+$/, '').toLowerCase();
      if (folder.rutaCompleta.replace(/\/+$/, '').toLowerCase() === rootPath) {
        throw new AppError('No se puede eliminar la carpeta raíz institucional', 400);
      }

      await this.dropboxService.deleteFolder(folder.rutaCompleta || folder.dropboxId);
      await this.documentRepository.deleteFolderWithAudit(
        id,
        folder.rutaCompleta,
        folder as unknown as Record<string, unknown>,
        userId
      );
      this.lastFoldersSyncAt = Date.now();

      res.status(200).json({
        success: true,
        message: 'Carpeta eliminada de Dropbox y de la base de datos correctamente',
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * PDG-45: Lista documentos administrativos con búsqueda, filtros (carpeta, tipo, formato, año)
   * y paginación estándar compatible con la tabla del módulo admin.
   */
  public getDocuments = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = req.query as unknown as ListDocumentsQueryDTO;
      const searchTerm = query.q ?? query.search;

      let folderPathPrefix: string | undefined;
      if (query.carpetaId && query.includeSubfolders) {
        const folder = await this.documentRepository.findFolderById(query.carpetaId);
        if (!folder) {
          throw new AppError('Carpeta de filtro no encontrada', 404);
        }
        folderPathPrefix = folder.rutaCompleta;
      }

      const limit = query.limit;
      const offset =
        query.offset !== undefined ? query.offset : ((query.page ?? 1) - 1) * limit;
      const page = query.page ?? Math.floor(offset / limit) + 1;

      const { items, total } = await this.documentRepository.findAll({
        search: searchTerm,
        carpetaId: query.carpetaId,
        folderPathPrefix,
        tipo: query.tipo,
        formato: query.formato,
        anio: query.anio,
        estadoExtraccion: query.estadoExtraccion,
        skip: offset,
        take: limit,
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
      });

      const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

      res.status(200).json({
        success: true,
        total,
        count: items.length,
        pagination: {
          page,
          limit,
          offset,
          total,
          totalPages,
          hasNextPage: offset + items.length < total,
          hasPrevPage: offset > 0,
        },
        filters: {
          q: searchTerm ?? null,
          carpetaId: query.carpetaId ?? null,
          includeSubfolders: query.includeSubfolders,
          tipo: query.tipo ?? null,
          formato: query.formato ?? null,
          anio: query.anio ?? null,
          estadoExtraccion: query.estadoExtraccion ?? null,
        },
        data: items,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU03 / PDG-46: Previsualizar metadatos y vigencia del documento (proyección pública segura)
   */
  public getPreview = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const id = this.getParamId(req);
      const doc = await this.documentRepository.findById(id);

      if (!doc) {
        throw new AppError('Documento no encontrado o no disponible', 404);
      }

      const publicPreview = {
        id: doc.id,
        carpetaId: doc.carpetaId,
        codigoDocumental: doc.codigoDocumental,
        nombre: doc.nombre,
        descripcion: doc.descripcion,
        formato: doc.formato,
        tipo: doc.tipo,
        anio: doc.anio,
        rutaCompleta: doc.rutaCompleta,
        fechaModificacionDropbox: doc.fechaModificacionDropbox,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        carpeta: doc.carpeta
          ? {
              id: doc.carpeta.id,
              carpetaPadreId: doc.carpeta.carpetaPadreId,
              nombre: doc.carpeta.nombre,
              rutaCompleta: doc.carpeta.rutaCompleta,
            }
          : null,
        documentosLectura: doc.documentosLectura.map((lectura) => ({
          id: lectura.id,
          estadoExtraccion: lectura.estadoExtraccion,
          fechaCambio: lectura.fechaCambio,
          fechaCreacion: lectura.fechaCreacion,
        })),
        _count: doc._count,
      };

      res.status(200).json({
        success: true,
        data: publicPreview,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * PDG-48: Elimina físicamente un documento en Dropbox (`files/delete_v2`)
   * y en PostgreSQL (cascada sobre lectura/vectores) con salvaguardas anti-borrado accidental
   * y auditoría inmutable en `logs_user`.
   */
  public deleteDocument = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const id = this.getParamId(req);
      const userId = req.user?.userId;
      if (!userId) throw new AppError('No autenticado', 401);

      const query = req.query as unknown as DeleteDocumentQueryDTO;
      const doc = await this.documentRepository.findById(id);
      if (!doc) {
        throw new AppError('Documento no encontrado', 404);
      }

      // Salvaguarda 1: Doble confirmación opcional si el cliente envía código o nombre exacto
      if (
        query.confirmCodigo &&
        (doc.codigoDocumental ?? '').trim().toLowerCase() !==
          query.confirmCodigo.trim().toLowerCase()
      ) {
        throw new AppError(
          'El código documental de confirmación no coincide con el documento a eliminar',
          400
        );
      }
      if (
        query.confirmNombre &&
        doc.nombre.trim().toLowerCase() !== query.confirmNombre.trim().toLowerCase()
      ) {
        throw new AppError(
          'El nombre de confirmación no coincide con el documento a eliminar',
          400
        );
      }

      // Salvaguarda 2: Validar que la ruta pertenezca estrictamente a DROPBOX_FOLDER_PATH
      const rootPath = (
        env.DROPBOX_FOLDER_PATH.startsWith('/')
          ? env.DROPBOX_FOLDER_PATH
          : `/${env.DROPBOX_FOLDER_PATH}`
      )
        .replace(/\/+$/, '')
        .toLowerCase();

      const rawDocPath = (doc.rutaCompleta ?? '').trim();
      const normalizedDocPath = rawDocPath
        ? (rawDocPath.startsWith('/') ? rawDocPath : `/${rawDocPath}`).replace(/\/+$/, '')
        : '';

      if (normalizedDocPath) {
        if (
          normalizedDocPath === '/' ||
          normalizedDocPath.toLowerCase() === rootPath ||
          normalizedDocPath.split('/').includes('..')
        ) {
          throw new AppError(
            'Operación bloqueada: ruta inválida o protegida en Dropbox',
            400
          );
        }
        if (!normalizedDocPath.toLowerCase().startsWith(`${rootPath}/`)) {
          throw new AppError(
            'Operación bloqueada: el documento apunta fuera de la carpeta raíz institucional en Dropbox',
            400
          );
        }

        // Salvaguarda 3: Evitar borrar físicamente si otro registro apunta a la misma ruta
        const sharedRefs = await this.documentRepository.countOtherDocumentsByRutaCompleta(
          doc.rutaCompleta,
          id
        );
        if (sharedRefs > 0) {
          throw new AppError(
            'Operación bloqueada: existe otro documento registrado en la misma ruta de Dropbox',
            409
          );
        }
      }

      const dropboxTarget = doc.dropboxFileId?.trim() || normalizedDocPath;
      if (!dropboxTarget) {
        throw new AppError(
          'El documento no tiene una ruta o identificador válido en Dropbox para eliminar',
          400
        );
      }

      await this.dropboxService.deleteFile(dropboxTarget);

      const deleted = await this.documentRepository.deleteWithAudit(
        id,
        doc as unknown as Record<string, unknown>,
        userId
      );

      res.status(200).json({
        success: true,
        message: 'Documento eliminado de Dropbox y de la base de datos correctamente',
        data: {
          id: deleted.id,
          codigoDocumental: deleted.codigoDocumental,
          nombre: deleted.nombre,
          rutaCompleta: deleted.rutaCompleta,
          dropboxDeleted: true,
        },
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU04: Descargar documento original (Redirección / Enlace seguro de Dropbox)
   * Registra automáticamente en LOGS_USER (RF-14)
   */
  public downloadDocument = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const id = this.getParamId(req);
      const doc = await this.documentRepository.findById(id);

      if (!doc) {
        throw new AppError('Documento no encontrado', 404);
      }

      const downloadUrl = await this.dropboxService.getTemporaryDownloadLink(doc.dropboxFileId);

      // Auditoría no bloqueante en LOGS_USER
      const auditUserId = req.user?.userId ?? null;
      setImmediate(async () => {
        try {
          await this.documentRepository.recordDownloadAudit(id, auditUserId, {
            nombre: doc.nombre,
            codigoDocumental: doc.codigoDocumental,
            rutaCompleta: doc.rutaCompleta,
          });
        } catch (auditErr) {
          console.error('Error registrando auditoría de descarga:', auditErr);
        }
      });

      res.status(200).json({
        success: true,
        data: {
          downloadUrl,
          nombre: doc.nombre,
          formato: doc.formato,
        },
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU07: Modificar / actualizar metadatos y reemplazar archivo en Dropbox
   * eliminando la versión anterior si cambia el archivo o su ruta.
   */
  public updateMetadata = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const id = this.getParamId(req);
      const data = req.body as UpdateDocumentMetadataDTO;
      const userId = req.user?.userId;

      if (!userId) throw new AppError('No autenticado', 401);

      const previous = await this.documentRepository.findById(id);
      if (!previous) throw new AppError('Documento no encontrado', 404);

      let targetFolder = previous.carpeta;
      if (data.carpetaId && data.carpetaId !== previous.carpetaId) {
        const foundFolder = await this.documentRepository.findFolderById(data.carpetaId);
        if (!foundFolder) {
          throw new AppError('Carpeta destino no encontrada', 404);
        }
        targetFolder = foundFolder;
      }

      let nextDropboxFileId = data.dropboxFileId;
      let nextRutaCompleta = data.rutaCompleta;
      let nextFormato = data.formato;
      let nextHashContenido = data.hashContenido;
      let nextFechaModificacion: Date | undefined;
      let fileUpdated = false;
      let oldDropboxPathToDelete: string | null = null;

      if (req.file) {
        const { formato, hashContenido, uploaded } = await this.prepareAndUploadFile(
          req.file,
          targetFolder.rutaCompleta,
          data.formato,
          data.rutaCompleta,
          id
        );
        nextFormato = formato;
        nextHashContenido = hashContenido;
        nextDropboxFileId = uploaded.id;
        nextRutaCompleta = uploaded.pathDisplay;
        nextFechaModificacion = uploaded.serverModified;
        fileUpdated = true;

        // Si el nuevo archivo se subió a otra ruta o tiene un ID diferente en Dropbox,
        // eliminamos la versión anterior para no consumir almacenamiento duplicado.
        const isDifferentPath =
          uploaded.pathDisplay.toLowerCase() !== previous.rutaCompleta.toLowerCase();
        const isDifferentId = uploaded.id !== previous.dropboxFileId;

        if (isDifferentPath && isDifferentId) {
          oldDropboxPathToDelete = previous.rutaCompleta || previous.dropboxFileId;
        }
      } else if (data.rutaCompleta && !data.dropboxFileId) {
        const candidatePath = normalizeDropboxPath(targetFolder.rutaCompleta, data.rutaCompleta);
        if (candidatePath.toLowerCase() !== previous.rutaCompleta.toLowerCase()) {
          const resolved = await this.resolveExistingDropboxFile(
            targetFolder.rutaCompleta,
            data.rutaCompleta,
            data.formato
          );
          nextDropboxFileId = resolved.dropboxFileId;
          nextRutaCompleta = resolved.rutaCompleta;
          nextFormato = resolved.formato;
          nextHashContenido = data.hashContenido ?? resolved.hashContenido;
          nextFechaModificacion = resolved.fechaModificacionDropbox;
          fileUpdated = true;

          if (resolved.dropboxFileId !== previous.dropboxFileId) {
            oldDropboxPathToDelete = previous.rutaCompleta || previous.dropboxFileId;
          }
        }
      } else if (
        (data.dropboxFileId && data.dropboxFileId !== previous.dropboxFileId) ||
        (data.rutaCompleta && data.rutaCompleta.toLowerCase() !== previous.rutaCompleta.toLowerCase())
      ) {
        if (data.rutaCompleta) {
          nextRutaCompleta = normalizeDropboxPath(targetFolder.rutaCompleta, data.rutaCompleta);
        }
        fileUpdated = true;
        oldDropboxPathToDelete = previous.rutaCompleta || previous.dropboxFileId;
      }

      if (nextDropboxFileId && nextDropboxFileId !== previous.dropboxFileId) {
        const existingDoc = await this.documentRepository.findByDropboxFileId(nextDropboxFileId);
        if (existingDoc && existingDoc.id !== id) {
          throw new AppError(
            'El archivo de Dropbox seleccionado ya está vinculado a otro documento',
            409
          );
        }
      }

      if (oldDropboxPathToDelete) {
        // Salvaguarda anti-borrado compartido antes de eliminar versión reemplazada en Dropbox (A-02)
        const sharedRefs = await this.documentRepository.countOtherDocumentsByRutaCompleta(
          previous.rutaCompleta,
          id
        );
        if (sharedRefs === 0) {
          await this.dropboxService.deleteFile(oldDropboxPathToDelete);
        }
      }

      const updated = await this.documentRepository.updateMetadataWithAudit(
        id,
        {
          carpetaId: data.carpetaId,
          codigoDocumental: data.codigoDocumental,
          nombre: data.nombre,
          descripcion: data.descripcion,
          tipo: data.tipo,
          anio: data.anio,
          formato: nextFormato,
          dropboxFileId: nextDropboxFileId,
          rutaCompleta: nextRutaCompleta,
          hashContenido: nextHashContenido,
          fechaModificacionDropbox: nextFechaModificacion,
        },
        previous as unknown as Record<string, unknown>,
        userId,
        fileUpdated
      );

      let indexacion: IndexDocumentResult | undefined;
      let indexingInBackground = false;
      if (fileUpdated) {
        const indexStatus = await this.triggerIndexingWithBoundedWait(updated.id, {
          buffer: req.file?.buffer,
          userId,
          trigger: 'UPLOAD_REPLACE',
        });
        indexacion = indexStatus.result;
        indexingInBackground = indexStatus.runningInBackground;
      }

      const finalDoc =
        fileUpdated && !indexingInBackground
          ? ((await this.documentRepository.findById(updated.id)) ?? updated)
          : updated;

      res.status(200).json({
        success: true,
        message: indexingInBackground
          ? 'Metadatos actualizados correctamente. La vectorización continúa en segundo plano.'
          : indexacion?.estadoExtraccion === 'REINDEXAR'
            ? `Metadatos actualizados correctamente. ${indexacion.mensajeError ?? 'Vectorización parcial guardada; pulsa Reindexar para completar.'}`
            : 'Metadatos actualizados correctamente',
        data: finalDoc,
        ...(indexacion ? { indexacion } : {}),
        ...(indexingInBackground ? { indexacionEnProceso: true } : {}),
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU08: Crear / asociar / vincular archivo en Dropbox con sus metadatos.
   * Si no se adjunta archivo (`req.file`) ni `dropboxFileId`, resuelve automáticamente
   * los metadatos reales en Dropbox a partir de `rutaCompleta`.
   */
  public linkDropboxFile = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = req.body as LinkDropboxFileDTO;
      const userId = req.user?.userId;

      if (!userId) throw new AppError('No autenticado', 401);

      const folder = await this.documentRepository.findFolderById(data.carpetaId);
      if (!folder) {
        throw new AppError('Carpeta destino no encontrada', 404);
      }

      let dropboxFileId = data.dropboxFileId;
      let rutaCompleta = data.rutaCompleta;
      let formato = data.formato;
      let hashContenido = data.hashContenido;
      let fechaModificacionDropbox = new Date();

      if (req.file) {
        const {
          formato: uploadedFormat,
          hashContenido: uploadedHash,
          uploaded,
        } = await this.prepareAndUploadFile(
          req.file,
          folder.rutaCompleta,
          data.formato,
          data.rutaCompleta
        );
        formato = uploadedFormat;
        hashContenido = uploadedHash;
        dropboxFileId = uploaded.id;
        rutaCompleta = uploaded.pathDisplay;
        fechaModificacionDropbox = uploaded.serverModified;
      } else if (rutaCompleta && !dropboxFileId) {
        const resolved = await this.resolveExistingDropboxFile(
          folder.rutaCompleta,
          rutaCompleta,
          data.formato
        );
        dropboxFileId = resolved.dropboxFileId;
        rutaCompleta = resolved.rutaCompleta;
        formato = resolved.formato;
        hashContenido =
          data.hashContenido && data.hashContenido !== DEFAULT_CONTENT_HASH
            ? data.hashContenido
            : resolved.hashContenido;
        fechaModificacionDropbox = resolved.fechaModificacionDropbox;
      } else if (dropboxFileId && rutaCompleta) {
        rutaCompleta = normalizeDropboxPath(folder.rutaCompleta, rutaCompleta);
        formato = this.resolveFormatFromName(rutaCompleta, data.formato);
      } else {
        throw new AppError(
          'Debe adjuntar un archivo o proporcionar la ruta completa del archivo en Dropbox',
          400
        );
      }

      const existingById = await this.documentRepository.findByDropboxFileId(dropboxFileId);
      if (existingById) {
        throw new AppError(
          'Ya existe un documento vinculado con ese archivo de Dropbox. Usa Editar para actualizarlo.',
          409
        );
      }

      const newDoc = await this.documentRepository.createWithAudit(
        {
          carpetaId: data.carpetaId,
          codigoDocumental: data.codigoDocumental,
          dropboxFileId,
          nombre: data.nombre,
          descripcion: data.descripcion,
          formato,
          tipo: data.tipo,
          anio: data.anio,
          rutaCompleta,
          hashContenido,
          fechaModificacionDropbox,
        },
        userId
      );

      // PDG-51: Disparar extracción y vectorización automática con espera acotada para evitar timeout en frontend
      const indexStatus = await this.triggerIndexingWithBoundedWait(newDoc.id, {
        buffer: req.file?.buffer,
        userId,
        trigger: 'UPLOAD_CREATE',
      });

      const finalDoc = indexStatus.runningInBackground
        ? newDoc
        : ((await this.documentRepository.findById(newDoc.id)) ?? newDoc);

      res.status(201).json({
        success: true,
        message: indexStatus.runningInBackground
          ? 'Documento creado y vinculado en Dropbox exitosamente. La vectorización continúa en segundo plano.'
          : indexStatus.result?.estadoExtraccion === 'REINDEXAR'
            ? `Documento creado y vinculado en Dropbox exitosamente. ${indexStatus.result.mensajeError ?? 'Vectorización parcial guardada; pulsa Reindexar para completar.'}`
            : 'Documento creado y vinculado en Dropbox exitosamente',
        data: finalDoc,
        ...(indexStatus.result ? { indexacion: indexStatus.result } : {}),
        ...(indexStatus.runningInBackground ? { indexacionEnProceso: true } : {}),
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * PDG-51: Reindexación y vectorización bajo demanda de un documento registrado.
   * Soporta reanudación incremental cuando un archivo grande alcanza cuota 429 o presupuesto Vercel.
   */
  public reindexDocument = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const id = this.getParamId(req);
      const userId = req.user?.userId;
      if (!userId) throw new AppError('No autenticado', 401);

      const timeBudgetMs = process.env.VERCEL
        ? DocumentController.VERCEL_REINDEX_BUDGET_MS
        : undefined;

      const result = await this.syncService.indexDocument(id, {
        userId,
        recordAudit: true,
        trigger: 'REINDEX_MANUAL',
        timeBudgetMs,
      });

      const responseMessage =
        result.estadoExtraccion === 'VECTORIZADO'
          ? `Documento vectorizado correctamente (${result.totalVectores} fragmentos).`
          : result.estadoExtraccion === 'REINDEXAR'
            ? (result.mensajeError ??
              `Vectorización parcial guardada (${result.totalVectores}/${result.chunksGenerados} fragmentos). Vuelve a pulsar Reindexar para continuar.`)
            : 'El documento no pudo vectorizarse y quedó marcado como DESCONOCIDO.';

      const responseData: {
        documentoId: string;
        estadoExtraccion: 'VECTORIZADO' | 'DESCONOCIDO' | 'REINDEXAR';
        totalVectores: number;
        chunksGenerados: number;
        chunksPendientes?: number;
        parcial?: boolean;
        retryAfterSeconds?: number;
        modoEmbedding: 'live' | 'mock';
        mensajeError?: string;
      } = {
        documentoId: result.documentoId,
        estadoExtraccion: result.estadoExtraccion,
        totalVectores: result.totalVectores,
        chunksGenerados: result.chunksGenerados,
        ...(result.chunksPendientes !== undefined
          ? { chunksPendientes: result.chunksPendientes }
          : {}),
        ...(result.parcial !== undefined ? { parcial: result.parcial } : {}),
        ...(result.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: result.retryAfterSeconds }
          : {}),
        modoEmbedding: result.modoEmbedding,
        ...(result.estadoExtraccion !== 'VECTORIZADO' && result.mensajeError
          ? { mensajeError: result.mensajeError }
          : {}),
      };

      res.status(200).json({
        success: true,
        message: responseMessage,
        data: responseData,
      });
    } catch (error) {
      next(error);
    }
  };
}
