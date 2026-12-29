import crypto from 'crypto';
import path from 'path';
import { type PrismaClient } from '@prisma/client';
import { type DropboxService } from './dropbox.service.js';
import { type ParserService } from './parser.service.js';
import {
  EmbeddingRateLimitError,
  type AIService,
  type EmbeddingMode,
} from './ai.service.js';
import {
  type DocumentRepository,
  type DocumentVectorPersistenceChunk,
} from '../repositories/document.repository.js';
import { type AuditRepository } from '../repositories/audit.repository.js';
import { TextChunker } from '../utils/textChunker.js';
import { AppError } from '../utils/appError.js';
import { PIISanitizer } from '../utils/piiSanitizer.js';

export type IndexDocumentTrigger =
  | 'REINDEX_MANUAL'
  | 'UPLOAD_CREATE'
  | 'UPLOAD_REPLACE'
  | 'CRON_SYNC';

export interface IndexDocumentOptions {
  buffer?: Buffer;
  userId?: string | null;
  recordAudit?: boolean;
  trigger?: IndexDocumentTrigger;
  timeBudgetMs?: number;
  forceRestart?: boolean;
}

export interface IndexDocumentResult {
  documentoId: string;
  estadoExtraccion: 'VECTORIZADO' | 'DESCONOCIDO' | 'REINDEXAR';
  totalVectores: number;
  chunksGenerados: number;
  chunksPendientes?: number;
  parcial?: boolean;
  retryAfterSeconds?: number;
  modoEmbedding: EmbeddingMode;
  mensajeError?: string;
}

const SUPPORTED_SYNC_EXTENSIONS = new Set(['pdf', 'docx', 'doc', 'xlsx', 'xls']);
const MAX_CONTEXT_DESCRIPTION_LENGTH = 300;

interface DocumentMetadataContext {
  codigoDocumental?: string | null;
  nombre: string;
  tipo?: string | null;
  anio?: number | null;
  descripcion?: string | null;
  carpeta?: { nombre?: string | null } | null;
}

const buildDocumentContextHeader = (doc: DocumentMetadataContext): string => {
  const parts: string[] = [];

  if (doc.codigoDocumental?.trim()) {
    parts.push(`Código: ${doc.codigoDocumental.trim()}`);
  }
  if (doc.nombre?.trim()) {
    parts.push(`Documento: ${doc.nombre.trim()}`);
  }
  if (doc.tipo?.trim()) {
    parts.push(`Tipo: ${doc.tipo.trim()}`);
  }
  if (typeof doc.anio === 'number' && Number.isFinite(doc.anio)) {
    parts.push(`Año: ${doc.anio}`);
  }
  if (doc.carpeta?.nombre?.trim()) {
    parts.push(`Dependencia: ${doc.carpeta.nombre.trim()}`);
  }
  if (doc.descripcion?.trim()) {
    const compactDesc = doc.descripcion.replace(/\s+/g, ' ').trim();
    const trimmedDesc =
      compactDesc.length > MAX_CONTEXT_DESCRIPTION_LENGTH
        ? `${compactDesc.slice(0, MAX_CONTEXT_DESCRIPTION_LENGTH).trim()}...`
        : compactDesc;
    parts.push(`Descripción: ${trimmedDesc}`);
  }

  return parts.join(' | ');
};

export class SyncService {
  private readonly prisma: PrismaClient;
  private readonly dropboxService: DropboxService;
  private readonly parserService: ParserService;
  private readonly aiService: AIService;
  private readonly documentRepository: DocumentRepository;
  private readonly auditRepository: AuditRepository;

  constructor(
    prisma: PrismaClient,
    dropboxService: DropboxService,
    parserService: ParserService,
    aiService: AIService,
    documentRepository: DocumentRepository,
    auditRepository: AuditRepository
  ) {
    this.prisma = prisma;
    this.dropboxService = dropboxService;
    this.parserService = parserService;
    this.aiService = aiService;
    this.documentRepository = documentRepository;
    this.auditRepository = auditRepository;
  }

  /**
   * Descarga el archivo desde Dropbox en modo solo lectura usando `dropboxFileId`
   * con respaldo opcional por `rutaCompleta` si difiere.
   */
  private async downloadDocumentBuffer(
    dropboxFileId: string,
    rutaCompleta: string
  ): Promise<Buffer> {
    const primaryTarget = dropboxFileId?.trim() || rutaCompleta?.trim();
    if (!primaryTarget) {
      throw new AppError(
        'El documento no cuenta con un identificador o ruta válida en Dropbox para descarga',
        400
      );
    }

    try {
      return await this.dropboxService.downloadFileBuffer(primaryTarget);
    } catch (primaryError: unknown) {
      const fallbackPath = rutaCompleta?.trim();
      if (fallbackPath && fallbackPath !== primaryTarget) {
        return this.dropboxService.downloadFileBuffer(fallbackPath);
      }
      throw primaryError;
    }
  }

  /**
   * Registra la auditoría de indexación/reindexación en `logs_user` sin tumbar el flujo si falla.
   */
  private async recordIndexAudit(params: {
    documentoId: string;
    userId: string | null;
    trigger: IndexDocumentTrigger;
    estadoExtraccion: 'VECTORIZADO' | 'DESCONOCIDO' | 'REINDEXAR';
    totalVectores: number;
    chunksGenerados: number;
    chunksPendientes?: number;
    retryAfterSeconds?: number;
    modoEmbedding: EmbeddingMode;
    motivoFallo?: string;
    mensajeError?: string;
    metadataExtraccion?: Record<string, string>;
  }): Promise<void> {
    try {
      await this.auditRepository.logEvent({
        userId: params.userId,
        documentoId: params.documentoId,
        accion: 'REINDEXAR',
        entidad: 'DOCUMENTO',
        contenidoNuevo: {
          origen: params.trigger,
          estadoExtraccion: params.estadoExtraccion,
          totalVectores: params.totalVectores,
          chunksGenerados: params.chunksGenerados,
          ...(params.chunksPendientes !== undefined
            ? { chunksPendientes: params.chunksPendientes }
            : {}),
          ...(params.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: params.retryAfterSeconds }
            : {}),
          modoEmbedding: params.modoEmbedding,
          ...(params.motivoFallo ? { motivoFallo: params.motivoFallo } : {}),
          ...(params.mensajeError ? { mensajeError: params.mensajeError } : {}),
          ...(params.metadataExtraccion ? { metadataExtraccion: params.metadataExtraccion } : {}),
        },
      });
    } catch (auditError: unknown) {
      console.error('Error registrando auditoría de indexación en logs_user:', auditError);
    }
  }

  /**
   * PDG-22, PDG-38, PDG-39 y PDG-51:
   * Pipeline reutilizable de extracción multiformato, fragmentación (chunks),
   * generación de embeddings 768d (con sanitización PII) y persistencia transaccional en pgvector.
   */
  public async indexDocument(
    documentoId: string,
    options?: IndexDocumentOptions
  ): Promise<IndexDocumentResult> {
    const startedAt = Date.now();
    const deadlineMs =
      typeof options?.timeBudgetMs === 'number' && options.timeBudgetMs > 0
        ? startedAt + options.timeBudgetMs
        : undefined;

    const doc = await this.documentRepository.findById(documentoId);
    if (!doc) {
      throw new AppError('Documento no encontrado', 404);
    }

    const aiConfig = this.aiService.getConfigSummary();
    const modoEmbedding: EmbeddingMode = aiConfig.apiKeyConfigured ? 'live' : 'mock';
    const trigger: IndexDocumentTrigger = options?.trigger ?? 'REINDEX_MANUAL';
    const shouldAudit = options?.recordAudit ?? true;
    const auditUserId = options?.userId ?? null;

    const fileBuffer =
      options?.buffer ?? (await this.downloadDocumentBuffer(doc.dropboxFileId, doc.rutaCompleta));

    const contentHash =
      fileBuffer.length > 0
        ? crypto.createHash('sha256').update(fileBuffer).digest('hex')
        : doc.hashContenido;

    // 1. Extracción real multiformato con manejo seguro de errores (PDG-38 + PDG-39)
    const extracted = await this.parserService.extractText(fileBuffer, doc.formato);

    if (!extracted.ok) {
      const mensajeError =
        extracted.errorMessage ?? 'No fue posible extraer texto legible del documento.';

      await this.documentRepository.markDocumentExtractionUnknown(doc.id, contentHash);

      console.warn('[INGEST][DESCONOCIDO]', {
        documentoId: doc.id,
        formato: doc.formato,
        motivo: extracted.failureReason ?? 'EXTRACTION_ERROR',
        mensajeError,
      });

      if (shouldAudit) {
        await this.recordIndexAudit({
          documentoId: doc.id,
          userId: auditUserId,
          trigger,
          estadoExtraccion: 'DESCONOCIDO',
          totalVectores: 0,
          chunksGenerados: 0,
          modoEmbedding,
          motivoFallo: extracted.failureReason ?? 'EXTRACTION_ERROR',
          mensajeError,
          metadataExtraccion: extracted.metadata,
        });
      }

      return {
        documentoId: doc.id,
        estadoExtraccion: 'DESCONOCIDO',
        totalVectores: 0,
        chunksGenerados: 0,
        modoEmbedding,
        mensajeError,
      };
    }

    // 2. Fragmentación en chunks con ventana y solapamiento institucional (Regla IA-04)
    const chunks = TextChunker.split(extracted.text);

    if (chunks.length === 0) {
      const mensajeError = 'No se generaron fragmentos de texto útiles tras el procesamiento.';
      await this.documentRepository.markDocumentExtractionUnknown(doc.id, contentHash);

      if (shouldAudit) {
        await this.recordIndexAudit({
          documentoId: doc.id,
          userId: auditUserId,
          trigger,
          estadoExtraccion: 'DESCONOCIDO',
          totalVectores: 0,
          chunksGenerados: 0,
          modoEmbedding,
          motivoFallo: 'SCANNED_OR_NO_TEXT',
          mensajeError,
          metadataExtraccion: extracted.metadata,
        });
      }

      return {
        documentoId: doc.id,
        estadoExtraccion: 'DESCONOCIDO',
        totalVectores: 0,
        chunksGenerados: 0,
        modoEmbedding,
        mensajeError,
      };
    }

    // 3. Reanudación inteligente: si el archivo tiene el mismo hashContenido y progreso parcial
    //    previo en documento_vector, conservar los fragmentos ya guardados y procesar solo los faltantes.
    const latestReading = doc.documentosLectura?.[0];
    const sameContentHash = latestReading?.hashContenido === contentHash;
    const canTryResume =
      !options?.forceRestart &&
      sameContentHash &&
      (latestReading?.estadoExtraccion === 'REINDEXAR' ||
        latestReading?.estadoExtraccion === 'RECONOCIDO');

    let existingValidIndices = new Set<number>();
    if (canTryResume) {
      const existingIndices = await this.documentRepository.getExistingVectorChunkIndices(doc.id);
      const allWithinBounds = existingIndices.every(
        (idx) => Number.isInteger(idx) && idx >= 0 && idx < chunks.length
      );
      if (allWithinBounds && existingIndices.length > 0 && existingIndices.length < chunks.length) {
        existingValidIndices = new Set(existingIndices);
      }
    }

    const isResuming = existingValidIndices.size > 0;
    if (!isResuming) {
      await this.documentRepository.resetDocumentVectorsForReindex(doc.id, contentHash);
    }

    // 4. Enriquecimiento contextual con metadatos oficiales y embeddings asimétricos RETRIEVAL_DOCUMENT
    //    con persistencia incremental por micro-lote para nunca perder avance en Vercel Hobby (60 s).
    const contextHeader = buildDocumentContextHeader(doc);
    const pendingItems: Array<{
      numeroChunk: number;
      sanitizedText: string;
      embeddingInput: string;
    }> = [];

    for (let index = 0; index < chunks.length; index++) {
      if (existingValidIndices.has(index)) {
        continue;
      }
      const chunkText = chunks[index];
      pendingItems.push({
        numeroChunk: index,
        sanitizedText: PIISanitizer.sanitize(chunkText),
        embeddingInput: contextHeader ? `${contextHeader}\n\n${chunkText}` : chunkText,
      });
    }

    let persistedCount = existingValidIndices.size;

    try {
      await this.aiService.generateEmbeddingsBatch(
        pendingItems.map((item) => item.embeddingInput),
        {
          taskType: 'RETRIEVAL_DOCUMENT',
          title: doc.nombre,
          deadlineMs,
          onBatchCompleted: async (batchStartIndex, batchVectors) => {
            const batchToPersist: DocumentVectorPersistenceChunk[] = batchVectors.map(
              (embedding, offset) => {
                const target = pendingItems[batchStartIndex + offset];
                return {
                  numeroChunk: target.numeroChunk,
                  fragmentoTexto: target.sanitizedText,
                  embedding,
                };
              }
            );

            const saved = await this.documentRepository.persistDocumentVectorBatch(
              doc.id,
              batchToPersist,
              aiConfig.dimension
            );
            persistedCount += saved;
          },
        }
      );
    } catch (embeddingError: unknown) {
      if (embeddingError instanceof EmbeddingRateLimitError) {
        await this.documentRepository.updateDocumentReadingStatus(
          doc.id,
          'REINDEXAR',
          contentHash
        );

        const chunksPendientes = Math.max(0, chunks.length - persistedCount);
        const retryAfterSeconds = embeddingError.retryAfterSeconds ?? 45;
        const partialMessage =
          persistedCount > 0
            ? `Vectorización parcial guardada (${persistedCount}/${chunks.length} fragmentos). Límite temporal de Gemini alcanzado; vuelve a pulsar Reindexar en ~${retryAfterSeconds} segundos para continuar donde quedó.`
            : `Cuota temporal de Gemini alcanzada antes de guardar fragmentos (0/${chunks.length}). Vuelve a pulsar Reindexar en ~${retryAfterSeconds} segundos.`;

        console.warn('[INGEST][REINDEXAR_PARCIAL]', {
          documentoId: doc.id,
          persistedCount,
          totalChunks: chunks.length,
          chunksPendientes,
          retryAfterSeconds,
          resumedFrom: existingValidIndices.size,
        });

        if (shouldAudit) {
          await this.recordIndexAudit({
            documentoId: doc.id,
            userId: auditUserId,
            trigger,
            estadoExtraccion: 'REINDEXAR',
            totalVectores: persistedCount,
            chunksGenerados: chunks.length,
            chunksPendientes,
            retryAfterSeconds,
            modoEmbedding,
            motivoFallo: 'GEMINI_RATE_LIMIT_PARTIAL',
            mensajeError: partialMessage,
            metadataExtraccion: extracted.metadata,
          });
        }

        return {
          documentoId: doc.id,
          estadoExtraccion: 'REINDEXAR',
          totalVectores: persistedCount,
          chunksGenerados: chunks.length,
          chunksPendientes,
          parcial: true,
          retryAfterSeconds,
          modoEmbedding,
          mensajeError: partialMessage,
        };
      }

      throw embeddingError;
    }

    // 5. Marcar VECTORIZADO al completar 100% de los fragmentos
    await this.documentRepository.updateDocumentReadingStatus(doc.id, 'VECTORIZADO', contentHash);

    if (shouldAudit) {
      await this.recordIndexAudit({
        documentoId: doc.id,
        userId: auditUserId,
        trigger,
        estadoExtraccion: 'VECTORIZADO',
        totalVectores: persistedCount,
        chunksGenerados: chunks.length,
        chunksPendientes: 0,
        modoEmbedding,
        metadataExtraccion: extracted.metadata,
      });
    }

    return {
      documentoId: doc.id,
      estadoExtraccion: 'VECTORIZADO',
      totalVectores: persistedCount,
      chunksGenerados: chunks.length,
      chunksPendientes: 0,
      parcial: false,
      modoEmbedding,
    };
  }

  /**
   * Ejecuta el ciclo de sincronización e ingesta documental en LOGS_SINCRONIZACION_CRON_J (CU10 & CU11).
   * Los errores por archivo se aíslan para nunca interrumpir el lote completo (PDG-39).
   */
  public async executeSync(): Promise<{
    totalDetectados: number;
    totalProcesados: number;
    totalFallidos: number;
  }> {
    const startTime = new Date();
    const log = await this.prisma.logSincronizacionCronJ.create({
      data: {
        fechaInicio: startTime,
        estado: 'EN_PROGRESO',
        totalDetectados: 0,
        totalProcesados: 0,
        totalFallidos: 0,
      },
    });

    try {
      const allFiles = await this.dropboxService.listFiles();
      const files = allFiles.filter((file) => {
        const ext = path.extname(file.name).replace('.', '').toLowerCase();
        return SUPPORTED_SYNC_EXTENSIONS.has(ext);
      });

      let processed = 0;
      let failed = 0;

      for (const file of files) {
        try {
          const existingDoc = await this.documentRepository.findByDropboxFileIdOrPath(
            file.id,
            file.pathDisplay
          );

          if (!existingDoc) {
            await this.prisma.detalleSincronizacionCronJ.create({
              data: {
                logSincronizacionId: log.id,
                archivoRuta: file.pathDisplay,
                operacion: 'OMITIDO',
                mensajeError: 'Archivo en Dropbox aún no vinculado en la tabla documentos',
              },
            });
            continue;
          }

          // 1. Descargar buffer en modo solo lectura (RNF-03) y verificar SHA-256
          const buffer = await this.dropboxService.downloadFileBuffer(file.id);
          const contentHash = crypto.createHash('sha256').update(buffer).digest('hex');

          const latestReading = existingDoc.documentosLectura[0];
          if (
            latestReading?.estadoExtraccion === 'VECTORIZADO' &&
            latestReading.hashContenido === contentHash
          ) {
            processed++;
            continue;
          }

          // 2. Ejecutar pipeline real de extracción, chunking, embeddings y persistencia (PDG-22)
          const indexResult = await this.indexDocument(existingDoc.id, {
            buffer,
            userId: null,
            recordAudit: true,
            trigger: 'CRON_SYNC',
          });

          await this.prisma.detalleSincronizacionCronJ.create({
            data: {
              logSincronizacionId: log.id,
              archivoRuta: file.pathDisplay,
              operacion: latestReading ? 'MODIFICACION' : 'ALTA',
              mensajeError: indexResult.mensajeError ?? null,
            },
          });

          if (indexResult.estadoExtraccion === 'VECTORIZADO') {
            processed++;
          } else {
            failed++;
          }
        } catch (fileError: unknown) {
          failed++;
          const errorMessage =
            fileError instanceof Error ? fileError.message : 'Error inesperado procesando archivo';
          console.error('[SYNC][FILE_ERROR]', {
            archivoRuta: file.pathDisplay,
            error: errorMessage,
          });

          await this.prisma.detalleSincronizacionCronJ.create({
            data: {
              logSincronizacionId: log.id,
              archivoRuta: file.pathDisplay,
              operacion: 'ERROR',
              mensajeError: errorMessage,
            },
          });
        }
      }

      const finalEstado =
        failed === 0 ? 'EXITOSO' : processed > 0 ? 'PARCIAL' : 'FALLIDO';

      await this.prisma.logSincronizacionCronJ.update({
        where: { id: log.id },
        data: {
          fechaFin: new Date(),
          estado: finalEstado,
          totalDetectados: files.length,
          totalProcesados: processed,
          totalFallidos: failed,
        },
      });

      return {
        totalDetectados: files.length,
        totalProcesados: processed,
        totalFallidos: failed,
      };
    } catch (error) {
      await this.prisma.logSincronizacionCronJ.update({
        where: { id: log.id },
        data: {
          fechaFin: new Date(),
          estado: 'FALLIDO',
          totalFallidos: 1,
        },
      });
      throw error;
    }
  }
}
