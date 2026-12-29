import { type Prisma, type PrismaClient } from '@prisma/client';
import { type DropboxFolderMetadata } from '../services/dropbox.service.js';
import { type ExtractionStatus } from '../types/document.types.js';
import { AppError } from '../utils/appError.js';

export interface DocumentVectorPersistenceChunk {
  numeroChunk: number;
  fragmentoTexto: string;
  embedding: number[];
}

export interface PersistDocumentIndexResult {
  totalVectores: number;
  estadoExtraccion: 'VECTORIZADO' | 'DESCONOCIDO';
}

export interface CreateDocumentPersistenceInput {
  carpetaId: string;
  codigoDocumental?: string | null;
  dropboxFileId: string;
  nombre: string;
  descripcion?: string;
  formato: string;
  tipo?: string;
  anio?: number;
  rutaCompleta: string;
  hashContenido: string;
  fechaModificacionDropbox?: Date;
}

export interface UpdateDocumentPersistenceInput {
  carpetaId?: string;
  codigoDocumental?: string | null;
  nombre?: string;
  descripcion?: string;
  tipo?: string;
  anio?: number;
  formato?: string;
  dropboxFileId?: string;
  rutaCompleta?: string;
  hashContenido?: string;
  fechaModificacionDropbox?: Date;
}

export interface ListDocumentsFilterInput {
  search?: string;
  carpetaId?: string;
  folderPathPrefix?: string;
  tipo?: string;
  formato?: string;
  anio?: number;
  estadoExtraccion?: ExtractionStatus;
  skip: number;
  take: number;
  sortBy:
    | 'createdAt'
    | 'updatedAt'
    | 'nombre'
    | 'codigoDocumental'
    | 'anio'
    | 'fechaModificacionDropbox';
  sortOrder: 'asc' | 'desc';
}

const toJsonSnapshot = (value: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

const formatPgVectorLiteral = (embedding: number[], expectedDimension: number): string => {
  if (!Array.isArray(embedding) || embedding.length !== expectedDimension) {
    throw new AppError(
      `Dimensión de embedding inválida: se esperaban ${expectedDimension} componentes`,
      400
    );
  }

  for (const value of embedding) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new AppError('El vector de embedding contiene valores no finitos o inválidos', 400);
    }
  }

  return `[${embedding.join(',')}]`;
};

const upsertReadingStatusTx = async (
  tx: Prisma.TransactionClient,
  documentoId: string,
  estadoExtraccion: ExtractionStatus,
  hashContenido: string
): Promise<void> => {
  const existingReading = await tx.documentoLectura.findFirst({
    where: { documentoId },
    select: { id: true },
  });

  if (existingReading) {
    await tx.documentoLectura.updateMany({
      where: { documentoId },
      data: {
        estadoExtraccion,
        hashContenido,
        fechaCambio: new Date(),
      },
    });
  } else {
    await tx.documentoLectura.create({
      data: {
        documentoId,
        estadoExtraccion,
        hashContenido,
      },
    });
  }
};

export class DocumentRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findAll(filters: ListDocumentsFilterInput) {
    const andClauses: Prisma.DocumentoWhereInput[] = [];

    if (filters.search) {
      andClauses.push({
        OR: [
          { nombre: { contains: filters.search, mode: 'insensitive' } },
          { codigoDocumental: { contains: filters.search, mode: 'insensitive' } },
          { descripcion: { contains: filters.search, mode: 'insensitive' } },
          { rutaCompleta: { contains: filters.search, mode: 'insensitive' } },
          { tipo: { contains: filters.search, mode: 'insensitive' } },
        ],
      });
    }

    if (filters.carpetaId) {
      if (filters.folderPathPrefix) {
        const cleanPrefix = filters.folderPathPrefix.replace(/\/+$/, '');
        andClauses.push({
          OR: [
            { carpetaId: filters.carpetaId },
            {
              rutaCompleta: {
                startsWith: `${cleanPrefix}/`,
                mode: 'insensitive',
              },
            },
          ],
        });
      } else {
        andClauses.push({ carpetaId: filters.carpetaId });
      }
    }

    if (filters.tipo) {
      andClauses.push({
        tipo: {
          contains: filters.tipo,
          mode: 'insensitive',
        },
      });
    }

    if (filters.formato) {
      andClauses.push({
        formato: {
          equals: filters.formato,
          mode: 'insensitive',
        },
      });
    }

    if (filters.anio !== undefined) {
      andClauses.push({ anio: filters.anio });
    }

    if (filters.estadoExtraccion) {
      andClauses.push({
        documentosLectura: {
          some: {
            estadoExtraccion: filters.estadoExtraccion,
          },
        },
      });
    }

    const where: Prisma.DocumentoWhereInput = andClauses.length > 0 ? { AND: andClauses } : {};
    const orderBy: Prisma.DocumentoOrderByWithRelationInput[] =
      filters.sortBy === 'createdAt'
        ? [{ createdAt: filters.sortOrder }]
        : [{ [filters.sortBy]: filters.sortOrder }, { createdAt: 'desc' }];

    const [items, total] = await Promise.all([
      this.prisma.documento.findMany({
        where,
        include: {
          carpeta: true,
          documentosLectura: {
            orderBy: { fechaCambio: 'desc' },
          },
          _count: {
            select: {
              documentosVector: true,
            },
          },
        },
        orderBy,
        skip: filters.skip,
        take: filters.take,
      }),
      this.prisma.documento.count({ where }),
    ]);

    return { items, total };
  }

  public async findById(id: string) {
    return this.prisma.documento.findUnique({
      where: { id },
      include: {
        carpeta: true,
        documentosLectura: {
          orderBy: { fechaCambio: 'desc' },
        },
        _count: {
          select: {
            documentosVector: true,
          },
        },
      },
    });
  }

  public async countOtherDocumentsByRutaCompleta(
    rutaCompleta: string,
    excludeId: string
  ): Promise<number> {
    return this.prisma.documento.count({
      where: {
        id: { not: excludeId },
        rutaCompleta: {
          equals: rutaCompleta,
          mode: 'insensitive',
        },
      },
    });
  }

  public async findByDropboxFileId(dropboxFileId: string) {
    return this.prisma.documento.findUnique({
      where: { dropboxFileId },
    });
  }

  public async findLinkedDropboxFileIds(dropboxFileIds: string[]): Promise<Set<string>> {
    if (dropboxFileIds.length === 0) {
      return new Set();
    }
    const existing = await this.prisma.documento.findMany({
      where: {
        dropboxFileId: {
          in: dropboxFileIds,
        },
      },
      select: {
        dropboxFileId: true,
      },
    });
    return new Set(existing.map((doc) => doc.dropboxFileId));
  }

  public async findByRutaCompleta(rutaCompleta: string) {
    return this.prisma.documento.findFirst({
      where: {
        rutaCompleta: {
          equals: rutaCompleta,
          mode: 'insensitive',
        },
      },
    });
  }

  public async findFolderById(id: string) {
    return this.prisma.carpeta.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            subcarpetas: true,
            documentos: true,
          },
        },
      },
    });
  }

  public async findFolderByPath(rutaCompleta: string) {
    const cleanPath = rutaCompleta.replace(/\/+$/, '');
    return this.prisma.carpeta.findFirst({
      where: {
        rutaCompleta: {
          equals: cleanPath,
          mode: 'insensitive',
        },
      },
    });
  }

  public async createFolderWithAudit(
    data: {
      carpetaPadreId: string | null;
      dropboxId: string;
      nombre: string;
      rutaCompleta: string;
    },
    userId: string
  ) {
    return this.prisma.$transaction(async (tx) => {
      const created = await tx.carpeta.create({
        data: {
          carpetaPadreId: data.carpetaPadreId,
          dropboxId: data.dropboxId,
          nombre: data.nombre,
          rutaCompleta: data.rutaCompleta.replace(/\/+$/, ''),
        },
      });

      await tx.logUser.create({
        data: {
          userId,
          accion: 'CRUD_DOC',
          entidad: 'CARPETAS',
          contenidoNuevo: toJsonSnapshot(created),
        },
      });

      return created;
    });
  }

  public async updateFolderWithAudit(
    id: string,
    data: {
      nombre: string;
      carpetaPadreId: string | null;
      oldRutaCompleta: string;
      newRutaCompleta: string;
    },
    previous: Record<string, unknown>,
    userId: string
  ) {
    return this.prisma.$transaction(async (tx) => {
      const cleanOldPath = data.oldRutaCompleta.replace(/\/+$/, '');
      const cleanNewPath = data.newRutaCompleta.replace(/\/+$/, '');

      const updated = await tx.carpeta.update({
        where: { id },
        data: {
          nombre: data.nombre,
          carpetaPadreId: data.carpetaPadreId,
          rutaCompleta: cleanNewPath,
        },
      });

      if (cleanOldPath.toLowerCase() !== cleanNewPath.toLowerCase()) {
        const oldPrefix = `${cleanOldPath}/`;

        const descendantFolders = await tx.carpeta.findMany({
          where: {
            rutaCompleta: {
              startsWith: oldPrefix,
              mode: 'insensitive',
            },
          },
          select: { id: true, rutaCompleta: true },
        });

        for (const sub of descendantFolders) {
          const suffix = sub.rutaCompleta.slice(cleanOldPath.length);
          await tx.carpeta.update({
            where: { id: sub.id },
            data: { rutaCompleta: `${cleanNewPath}${suffix}` },
          });
        }

        const descendantDocs = await tx.documento.findMany({
          where: {
            rutaCompleta: {
              startsWith: oldPrefix,
              mode: 'insensitive',
            },
          },
          select: { id: true, rutaCompleta: true },
        });

        for (const doc of descendantDocs) {
          const suffix = doc.rutaCompleta.slice(cleanOldPath.length);
          await tx.documento.update({
            where: { id: doc.id },
            data: { rutaCompleta: `${cleanNewPath}${suffix}` },
          });
        }
      }

      await tx.logUser.create({
        data: {
          userId,
          accion: 'CRUD_DOC',
          entidad: 'CARPETAS',
          contenidoAnterior: toJsonSnapshot(previous),
          contenidoNuevo: toJsonSnapshot(updated),
        },
      });

      return updated;
    });
  }

  public async deleteFolderWithAudit(
    id: string,
    rutaCompleta: string,
    previous: Record<string, unknown>,
    userId: string
  ) {
    return this.prisma.$transaction(async (tx) => {
      const cleanPath = rutaCompleta.replace(/\/+$/, '');
      const prefix = `${cleanPath}/`;

      // Eliminar documentos dentro de la carpeta o sus subcarpetas antes de borrar la carpeta (onDelete: Restrict)
      await tx.documento.deleteMany({
        where: {
          OR: [
            { carpetaId: id },
            {
              rutaCompleta: {
                startsWith: prefix,
                mode: 'insensitive',
              },
            },
          ],
        },
      });

      await tx.carpeta.delete({
        where: { id },
      });

      await tx.logUser.create({
        data: {
          userId,
          accion: 'CRUD_DOC',
          entidad: 'CARPETAS',
          contenidoAnterior: toJsonSnapshot(previous),
          contenidoNuevo: toJsonSnapshot({
            eliminado: true,
            dropboxDeleted: true,
            rutaEliminada: cleanPath,
          }),
        },
      });
    });
  }

  public async findFolders(parentId?: string) {
    const rows = await this.prisma.carpeta.findMany({
      where: parentId ? { carpetaPadreId: parentId } : undefined,
      include: {
        _count: {
          select: {            subcarpetas: true,
            documentos: true,
          },
        },
      },
      orderBy: { rutaCompleta: 'asc' },
    });

    return rows.map((row) => ({
      id: row.id,
      carpetaPadreId: row.carpetaPadreId,
      dropboxId: row.dropboxId,
      nombre: row.nombre,
      rutaCompleta: row.rutaCompleta,
      createdAt: row.createdAt,
      totalSubcarpetas: row._count.subcarpetas,
      totalDocumentos: row._count.documentos,
    }));
  }

  public async syncSubfoldersFromDropbox(
    rootFolderPath: string,
    dropboxFolders: DropboxFolderMetadata[],
    parentIdFilter?: string
  ) {
    const normalizedRoot = (
      rootFolderPath.startsWith('/') ? rootFolderPath : `/${rootFolderPath}`
    ).replace(/\/+$/, '');

    const rootFolder = await this.prisma.carpeta.findFirst({
      where: {
        rutaCompleta: {
          equals: normalizedRoot,
          mode: 'insensitive',
        },
      },
    });

    const existingFolders = await this.prisma.carpeta.findMany({
      select: { id: true, dropboxId: true, nombre: true, rutaCompleta: true, carpetaPadreId: true },
    });

    const pathToId = new Map<string, string>();
    const byDropboxId = new Map<
      string,
      { id: string; nombre: string; rutaCompleta: string; carpetaPadreId: string | null }
    >();
    for (const existing of existingFolders) {
      const cleanExistingPath = existing.rutaCompleta.replace(/\/+$/, '');
      pathToId.set(cleanExistingPath.toLowerCase(), existing.id);
      byDropboxId.set(existing.dropboxId, {
        id: existing.id,
        nombre: existing.nombre,
        rutaCompleta: cleanExistingPath,
        carpetaPadreId: existing.carpetaPadreId,
      });
    }
    if (rootFolder) {
      pathToId.set(normalizedRoot.toLowerCase(), rootFolder.id);
    }

    const sortedFolders = [...dropboxFolders].sort((a, b) => {
      const depthA = a.pathDisplay.split('/').length;
      const depthB = b.pathDisplay.split('/').length;
      return depthA !== depthB ? depthA - depthB : a.pathDisplay.localeCompare(b.pathDisplay);
    });

    for (const folder of sortedFolders) {
      const cleanPath = folder.pathDisplay.replace(/\/+$/, '');
      if (cleanPath.toLowerCase() === normalizedRoot.toLowerCase()) {
        continue;
      }

      const lastSlash = cleanPath.lastIndexOf('/');
      const parentPath =
        lastSlash > 0 ? cleanPath.slice(0, lastSlash).toLowerCase() : normalizedRoot.toLowerCase();
      const carpetaPadreId = pathToId.get(parentPath) ?? rootFolder?.id ?? null;

      const current = byDropboxId.get(folder.id);
      if (
        current &&
        current.nombre === folder.name &&
        current.rutaCompleta === cleanPath &&
        current.carpetaPadreId === carpetaPadreId
      ) {
        pathToId.set(cleanPath.toLowerCase(), current.id);
        continue;
      }

      const saved = await this.prisma.carpeta.upsert({
        where: { dropboxId: folder.id },
        update: {
          nombre: folder.name,
          rutaCompleta: cleanPath,
          carpetaPadreId,
        },
        create: {
          dropboxId: folder.id,
          nombre: folder.name,
          rutaCompleta: cleanPath,
          carpetaPadreId,
        },
      });

      pathToId.set(cleanPath.toLowerCase(), saved.id);
    }

    return this.findFolders(parentIdFilter);
  }

  public async createWithAudit(data: CreateDocumentPersistenceInput, userId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const newDoc = await tx.documento.create({
          data: {
            carpetaId: data.carpetaId,
            codigoDocumental: data.codigoDocumental ?? null,
            dropboxFileId: data.dropboxFileId,
            nombre: data.nombre,
            descripcion: data.descripcion,
            formato: data.formato,
            tipo: data.tipo,
            anio: data.anio,
            rutaCompleta: data.rutaCompleta,
            hashContenido: data.hashContenido,
            fechaModificacionDropbox: data.fechaModificacionDropbox ?? new Date(),
          },
        });

        await tx.documentoLectura.create({
          data: {
            documentoId: newDoc.id,
            estadoExtraccion: 'RECONOCIDO',
            hashContenido: data.hashContenido,
          },
        });

        const fullDoc = await tx.documento.findUniqueOrThrow({
          where: { id: newDoc.id },
          include: {
            carpeta: true,
            documentosLectura: true,
          },
        });

        await tx.logUser.create({
          data: {
            documentoId: newDoc.id,
            userId,
            accion: 'CRUD_DOC',
            entidad: 'DOCUMENTOS',
            contenidoNuevo: toJsonSnapshot(fullDoc),
          },
        });

        return fullDoc;
      },
      { maxWait: 5000, timeout: 15000 }
    );
  }

  public async updateMetadataWithAudit(
    id: string,
    data: UpdateDocumentPersistenceInput,
    previous: Record<string, unknown>,
    userId: string,
    fileUpdated: boolean
  ) {
    return this.prisma.$transaction(
      async (tx) => {
        if (fileUpdated && data.hashContenido) {
          const existingReading = await tx.documentoLectura.findFirst({
            where: { documentoId: id },
          });

          if (existingReading) {
            await tx.documentoLectura.updateMany({
              where: { documentoId: id },
              data: {
                estadoExtraccion: 'RECONOCIDO',
                hashContenido: data.hashContenido,
                fechaCambio: new Date(),
              },
            });
          } else {
            await tx.documentoLectura.create({
              data: {
                documentoId: id,
                estadoExtraccion: 'RECONOCIDO',
                hashContenido: data.hashContenido,
              },
            });
          }
        }

        const updated = await tx.documento.update({
          where: { id },
          data: {
            carpetaId: data.carpetaId,
            codigoDocumental: data.codigoDocumental,
            nombre: data.nombre,
            descripcion: data.descripcion,
            tipo: data.tipo,
            anio: data.anio,
            formato: data.formato,
            dropboxFileId: data.dropboxFileId,
            rutaCompleta: data.rutaCompleta,
            hashContenido: data.hashContenido,
            fechaModificacionDropbox: data.fechaModificacionDropbox,
          },
          include: {
            carpeta: true,
            documentosLectura: true,
          },
        });

        await tx.logUser.create({
          data: {
            documentoId: id,
            userId,
            accion: 'CRUD_DOC',
            entidad: 'METADATOS',
            contenidoAnterior: toJsonSnapshot(previous),
            contenidoNuevo: toJsonSnapshot(updated),
          },
        });

        return updated;
      },
      { maxWait: 5000, timeout: 15000 }
    );
  }

  public async recordDownloadAudit(
    documentoId: string,
    userId: string | null,
    snapshot: { nombre: string; codigoDocumental: string | null; rutaCompleta: string }
  ) {
    return this.prisma.logUser.create({
      data: {
        userId,
        documentoId,
        accion: 'DESCARGA',
        entidad: 'DOCUMENTOS',
        contenidoNuevo: toJsonSnapshot(snapshot),
      },
    });
  }

  public async deleteWithAudit(
    id: string,
    previous: Record<string, unknown>,
    userId: string
  ) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Registrar auditoría inmutable en logs_user antes del borrado;
      //    al eliminar el documento, PostgreSQL aplica ON DELETE SET NULL en logs_user.documento_id.
      await tx.logUser.create({
        data: {
          userId,
          documentoId: id,
          accion: 'CRUD_DOC',
          entidad: 'DOCUMENTOS',
          contenidoAnterior: toJsonSnapshot(previous),
          contenidoNuevo: toJsonSnapshot({
            eliminado: true,
            dropboxDeleted: true,
            documentoIdEliminado: id,
            codigoDocumental:
              typeof previous.codigoDocumental === 'string' ? previous.codigoDocumental : null,
            nombre: typeof previous.nombre === 'string' ? previous.nombre : null,
            rutaEliminada: typeof previous.rutaCompleta === 'string' ? previous.rutaCompleta : null,
            dropboxFileId:
              typeof previous.dropboxFileId === 'string' ? previous.dropboxFileId : null,
          }),
        },
      });

      // 2. Eliminar documento (cascada automática sobre documento_lectura y documento_vector,
      //    conservando logs_user con documento_id = null).
      return tx.documento.delete({
        where: { id },
        select: {
          id: true,
          codigoDocumental: true,
          nombre: true,
          rutaCompleta: true,
          dropboxFileId: true,
        },
      });
    });
  }

  public async findByDropboxFileIdOrPath(dropboxFileId: string, rutaCompleta: string) {
    return this.prisma.documento.findFirst({
      where: {
        OR: [
          { dropboxFileId },
          {
            rutaCompleta: {
              equals: rutaCompleta,
              mode: 'insensitive',
            },
          },
        ],
      },
      include: {
        documentosLectura: {
          orderBy: { fechaCambio: 'desc' },
        },
      },
    });
  }

  /**
   * Consulta los índices (`numeroChunk`) ya vectorizados para un documento (soporte reanudable).
   */
  public async getExistingVectorChunkIndices(documentoId: string): Promise<number[]> {
    const rows = await this.prisma.documentoVector.findMany({
      where: { documentoId },
      select: { numeroChunk: true },
      orderBy: { numeroChunk: 'asc' },
    });
    return rows.map((row) => row.numeroChunk);
  }

  /**
   * Limpia los vectores previos de un documento y marca `documento_lectura` en `'REINDEXAR'`
   * con el `hashContenido` actual antes de iniciar una vectorización incremental desde cero.
   */
  public async resetDocumentVectorsForReindex(
    documentoId: string,
    hashContenido: string
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.documentoVector.deleteMany({
        where: { documentoId },
      });

      await upsertReadingStatusTx(tx, documentoId, 'REINDEXAR', hashContenido);
    });
  }

  /**
   * Persiste de forma idempotente un micro-lote de fragmentos en `documento_vector`
   * (eliminando únicamente colisiones de los mismos `numeroChunk` dentro del lote).
   */
  public async persistDocumentVectorBatch(
    documentoId: string,
    chunks: DocumentVectorPersistenceChunk[],
    expectedDimension: number
  ): Promise<number> {
    if (chunks.length === 0) {
      return 0;
    }

    const preparedChunks = chunks.map((chunk) => {
      if (!Number.isInteger(chunk.numeroChunk) || chunk.numeroChunk < 0) {
        throw new AppError('numeroChunk debe ser un entero no negativo', 400);
      }

      return {
        numeroChunk: chunk.numeroChunk,
        fragmentoTexto: chunk.fragmentoTexto,
        vectorLiteral: formatPgVectorLiteral(chunk.embedding, expectedDimension),
      };
    });

    const chunkNumbers = preparedChunks.map((item) => item.numeroChunk);

    return this.prisma.$transaction(
      async (tx) => {
        await tx.documentoVector.deleteMany({
          where: {
            documentoId,
            numeroChunk: { in: chunkNumbers },
          },
        });

        let insertedCount = 0;
        for (const item of preparedChunks) {
          const affected = await tx.$executeRaw`
            INSERT INTO documento_vector (documento_id, numero_chunk, fragmento_texto, embedding)
            VALUES (
              ${documentoId}::uuid,
              ${item.numeroChunk},
              ${item.fragmentoTexto},
              ${item.vectorLiteral}::vector
            );
          `;
          insertedCount += Number(affected);
        }

        return insertedCount;
      },
      { timeout: 25000 }
    );
  }

  /**
   * Actualiza el estado de extracción en `documento_lectura` (ej. 'VECTORIZADO' o 'REINDEXAR').
   */
  public async updateDocumentReadingStatus(
    documentoId: string,
    estadoExtraccion: ExtractionStatus,
    hashContenido: string
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await upsertReadingStatusTx(tx, documentoId, estadoExtraccion, hashContenido);
    });
  }

  /**
   * PDG-22: Dentro de una transacción segura elimina los vectores previos del documento,
   * inserta los nuevos fragmentos en `documento_vector` con cast `::vector`
   * y registra el estado `'VECTORIZADO'` en `documento_lectura`.
   */
  public async persistDocumentVectorsWithReadingStatus(
    documentoId: string,
    hashContenido: string,
    chunks: DocumentVectorPersistenceChunk[],
    expectedDimension: number
  ): Promise<PersistDocumentIndexResult> {
    if (chunks.length === 0) {
      return this.markDocumentExtractionUnknown(documentoId, hashContenido);
    }

    const preparedChunks = chunks.map((chunk) => {
      if (!Number.isInteger(chunk.numeroChunk) || chunk.numeroChunk < 0) {
        throw new AppError('numeroChunk debe ser un entero no negativo', 400);
      }

      return {
        numeroChunk: chunk.numeroChunk,
        fragmentoTexto: chunk.fragmentoTexto,
        vectorLiteral: formatPgVectorLiteral(chunk.embedding, expectedDimension),
      };
    });

    return this.prisma.$transaction(
      async (tx) => {
        await tx.documentoVector.deleteMany({
          where: { documentoId },
        });

        let insertedCount = 0;
        for (const item of preparedChunks) {
          const affected = await tx.$executeRaw`
            INSERT INTO documento_vector (documento_id, numero_chunk, fragmento_texto, embedding)
            VALUES (
              ${documentoId}::uuid,
              ${item.numeroChunk},
              ${item.fragmentoTexto},
              ${item.vectorLiteral}::vector
            );
          `;
          insertedCount += Number(affected);
        }

        await upsertReadingStatusTx(tx, documentoId, 'VECTORIZADO', hashContenido);

        return {
          totalVectores: insertedCount,
          estadoExtraccion: 'VECTORIZADO',
        };
      },
      { timeout: 60000 }
    );
  }

  /**
   * PDG-39 & PDG-22: Elimina vectores previos del documento (si existieran)
   * y actualiza `documento_lectura` al estado `'DESCONOCIDO'` dentro de una transacción.
   */
  public async markDocumentExtractionUnknown(
    documentoId: string,
    hashContenido: string
  ): Promise<PersistDocumentIndexResult> {
    return this.prisma.$transaction(async (tx) => {
      await tx.documentoVector.deleteMany({
        where: { documentoId },
      });

      await upsertReadingStatusTx(tx, documentoId, 'DESCONOCIDO', hashContenido);

      return {
        totalVectores: 0,
        estadoExtraccion: 'DESCONOCIDO',
      };
    });
  }

  public async count() {
    return this.prisma.documento.count();
  }
}
