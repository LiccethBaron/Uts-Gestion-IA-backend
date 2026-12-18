import { type Request, type Response, type NextFunction } from 'express';
import { prisma } from '../config/database.js';
import { type SyncService } from '../services/sync.service.js';
import { type VectorRepository } from '../repositories/vector.repository.js';
import { type AIService } from '../services/ai.service.js';
import { type AuditLogQueryDTO } from '../dtos/document.dto.js';

export class AdminController {
  private readonly syncService: SyncService;
  private readonly vectorRepo: VectorRepository;
  private readonly aiService: AIService;

  constructor(syncService: SyncService, vectorRepo: VectorRepository, aiService: AIService) {
    this.syncService = syncService;
    this.vectorRepo = vectorRepo;
    this.aiService = aiService;
  }

  /**
   * Obtiene métricas generales del sistema, estado del almacén vectorial pgvector y configuración IA
   */
  public getMetrics = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const [totalDocs, totalCarpetas, totalLogs, vectorHealth] = await Promise.all([
        prisma.documento.count(),
        prisma.carpeta.count(),
        prisma.logUser.count(),
        this.vectorRepo.checkVectorStoreHealth(),
      ]);

      const aiConfig = this.aiService.getConfigSummary();

      res.status(200).json({
        success: true,
        data: {
          totalDocumentos: totalDocs,
          totalCarpetas,
          totalLogsRegistrados: totalLogs,
          totalFragmentosVectorizados: vectorHealth.totalVectors,
          documentosVectorizados: vectorHealth.vectorizedDocuments,
          vectorStore: {
            pgvectorInstalled: vectorHealth.pgvectorInstalled,
            pgvectorVersion: vectorHealth.pgvectorVersion,
            hnswIndexReady: vectorHealth.hnswIndexReady,
            embeddingDimension: aiConfig.dimension,
          },
          aiConfig: {
            model: aiConfig.model,
            dimension: aiConfig.dimension,
            apiKeyConfigured: aiConfig.apiKeyConfigured,
            similarityThreshold: aiConfig.similarityThreshold,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * PDG-20 & PDG-21: Diagnóstico de conectividad del servicio de embeddings IA y salud de pgvector/HNSW
   */
  public getAIHealth = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const [aiHealth, vectorHealth] = await Promise.all([
        this.aiService.checkHealth(),
        this.vectorRepo.checkVectorStoreHealth(),
      ]);

      const ok = aiHealth.ok && vectorHealth.pgvectorInstalled && vectorHealth.hnswIndexReady;

      res.status(200).json({
        success: true,
        data: {
          ok,
          mode: aiHealth.mode,
          model: aiHealth.model,
          dimension: aiHealth.dimension,
          latencyMs: aiHealth.latencyMs,
          pgvectorInstalled: vectorHealth.pgvectorInstalled,
          hnswIndexReady: vectorHealth.hnswIndexReady,
          checkedAt: new Date().toISOString(),
          ...(aiHealth.error ? { error: aiHealth.error } : {}),
        },
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU09: Consultar historial de auditoría y cambios (LOGS_USER)
   */
  public getAuditLogs = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { accion, entidad, limit, offset } = req.query as unknown as AuditLogQueryDTO;

      const [logs, total] = await Promise.all([
        prisma.logUser.findMany({
          where: {
            accion: accion || undefined,
            entidad: entidad || undefined,
          },
          orderBy: { fechaCreacion: 'desc' },
          take: limit,
          skip: offset,
          include: {
            usuario: {
              select: { id: true, nombreCompleto: true, email: true },
            },
            documento: {
              select: { id: true, nombre: true, codigoDocumental: true },
            },
          },
        }),
        prisma.logUser.count({
          where: {
            accion: accion || undefined,
            entidad: entidad || undefined,
          },
        }),
      ]);

      res.status(200).json({
        success: true,
        total,
        count: logs.length,
        data: logs,
      });
    } catch (error) {
      next(error);
    }
  };

  /**
   * CU10 & CU11: Disparar sincronización manual con Dropbox y actualización de pgvector
   */
  public triggerSync = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await this.syncService.executeSync();

      res.status(200).json({
        success: true,
        message: 'Sincronización ejecutada exitosamente',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };
}
