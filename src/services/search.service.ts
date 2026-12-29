import {
  type RawDocumentSearchRow,
  type RepositorySearchPage,
  type SearchFilterCriteria,
  type VectorRepository,
} from '../repositories/vector.repository.js';
import { type AIService } from './ai.service.js';
import { type SearchQueryDTO } from '../dtos/search.dto.js';
import {
  type AffinityLevel,
  type DocumentFormat,
  type DocumentSearchResult,
  type SearchExecutionResult,
  type SearchFolderBreadcrumb,
  type SearchFolderItem,
  type SearchMode,
} from '../types/search.types.js';
import { env } from '../config/env.js';
import { PIISanitizer } from '../utils/piiSanitizer.js';

const VALID_FORMATS: readonly DocumentFormat[] = ['pdf', 'docx', 'xlsx', 'doc', 'xls'];
const MAX_LLM_JUSTIFICATIONS_PER_SEARCH = 5;

const normalizeFormat = (rawFormat: string): DocumentFormat => {
  const normalized = rawFormat.trim().toLowerCase() as DocumentFormat;
  return VALID_FORMATS.includes(normalized) ? normalized : 'pdf';
};

const toNumericScore = (value: number | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : parseFloat(String(value));
  if (!Number.isFinite(parsed)) return null;
  return parseFloat(Math.max(0, Math.min(1, parsed)).toFixed(4));
};

const resolveAffinityLevel = (score: number, threshold: number): AffinityLevel => {
  if (score >= 0.85) return 'ALTA';
  if (score >= threshold) return 'MEDIA';
  return 'BAJA';
};

const toIsoString = (value: Date | string | null | undefined): string | undefined => {
  if (!value) return undefined;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
};

export class SearchService {
  private readonly vectorRepo: VectorRepository;
  private readonly aiService: AIService;

  constructor(vectorRepo: VectorRepository, aiService: AIService) {
    this.vectorRepo = vectorRepo;
    this.aiService = aiService;
  }

  /**
   * Salvaguarda defensiva en capa de servicio: asegura que cada documento aparezca
   * una sola vez conservando el fragmento con mayor `scoreSimilitud`.
   */
  private deduplicateByBestDocument(rows: RawDocumentSearchRow[]): RawDocumentSearchRow[] {
    const byDocId = new Map<string, RawDocumentSearchRow>();

    for (const row of rows) {
      const currentScore = toNumericScore(row.scoreSimilitud) ?? 0;
      const existing = byDocId.get(row.id);
      if (!existing) {
        byDocId.set(row.id, row);
        continue;
      }

      const existingScore = toNumericScore(existing.scoreSimilitud) ?? 0;
      if (currentScore > existingScore) {
        byDocId.set(row.id, row);
      }
    }

    return Array.from(byDocId.values());
  }

  public async searchDocuments(params: SearchQueryDTO): Promise<SearchExecutionResult> {
    const startedAt = Date.now();
    const threshold = env.SIMILARITY_THRESHOLD;
    const rawQuery = params.q?.trim();
    const sanitizedQuery = rawQuery ? PIISanitizer.sanitize(rawQuery) : undefined;

    const limit = params.limit;
    const offset =
      params.offset !== undefined ? params.offset : ((params.page ?? 1) - 1) * limit;
    const page = params.page ?? Math.floor(offset / limit) + 1;

    const modoSolicitado: SearchMode = params.modo;
    // Si la consulta es solo por filtros o navegación de carpetas (sin texto libre), se ejecuta búsqueda convencional
    const modoUtilizado: SearchMode = !rawQuery ? 'convencional' : modoSolicitado;
    const isConventionalExplorer = modoSolicitado === 'convencional';
    const hasDocMetaFilters = Boolean(params.tipo || params.formato || params.anio !== undefined);

    let currentFolder: SearchFolderItem | null | undefined;
    let breadcrumbs: SearchFolderBreadcrumb[] | undefined;
    let carpetas: SearchFolderItem[] | undefined;

    if (isConventionalExplorer) {
      currentFolder = await this.vectorRepo.findFolderByIdWithCounts(params.carpetaId);
      const [resolvedBreadcrumbs, resolvedFolders] = await Promise.all([
        currentFolder
          ? this.vectorRepo.findFolderBreadcrumbs(currentFolder.id)
          : Promise.resolve<SearchFolderBreadcrumb[]>([]),
        sanitizedQuery
          ? this.vectorRepo.searchMatchingFolders(sanitizedQuery, params.carpetaId)
          : !hasDocMetaFilters && currentFolder
            ? this.vectorRepo.findDirectChildFolders(currentFolder.id)
            : Promise.resolve<SearchFolderItem[]>([]),
      ]);
      breadcrumbs = resolvedBreadcrumbs;
      carpetas = resolvedFolders;
    }

    // Al abrir la raíz en modo convencional sin texto ni filtros, mostrar únicamente los archivos directos de la raíz (estilo Dropbox)
    const effectiveCarpetaId =
      isConventionalExplorer &&
      !sanitizedQuery &&
      !hasDocMetaFilters &&
      !params.carpetaId &&
      !params.includeSubfolders &&
      currentFolder
        ? currentFolder.id
        : params.carpetaId;

    const filterCriteria: SearchFilterCriteria = {
      carpetaId: effectiveCarpetaId,
      includeSubfolders: params.includeSubfolders,
      tipo: params.tipo,
      formato: params.formato,
      anio: params.anio,
    };

    let repoPage: RepositorySearchPage;

    if (modoUtilizado === 'convencional') {
      repoPage = await this.vectorRepo.searchConventionalDocuments(
        sanitizedQuery,
        filterCriteria,
        limit,
        offset
      );
    } else if (modoUtilizado === 'semantico') {
      const queryVector = await this.aiService.generateEmbedding(sanitizedQuery ?? '', {
        taskType: 'RETRIEVAL_QUERY',
      });
      repoPage = await this.vectorRepo.searchSemanticDocuments(
        queryVector,
        filterCriteria,
        threshold,
        limit,
        offset,
        sanitizedQuery
      );
    } else {
      const queryVector = await this.aiService.generateEmbedding(sanitizedQuery ?? '', {
        taskType: 'RETRIEVAL_QUERY',
      });
      repoPage = await this.vectorRepo.searchHybridDocuments(
        queryVector,
        sanitizedQuery ?? '',
        filterCriteria,
        threshold,
        limit,
        offset
      );
    }

    const deduplicatedRows = this.deduplicateByBestDocument(repoPage.items);

    const data: DocumentSearchResult[] = await Promise.all(
      deduplicatedRows.map(async (doc, index) => {
        const scoreSemantico = toNumericScore(doc.scoreSemantico);
        const scoreLexico = toNumericScore(doc.scoreLexico);
        const scoreSimilitud = toNumericScore(doc.scoreSimilitud) ?? 0;

        const hasSemanticMatch = scoreSemantico !== null && scoreSemantico >= threshold;
        const hasLexicalMatch = scoreLexico !== null && scoreLexico > 0;

        let modoCoincidencia: SearchMode;
        if (modoUtilizado === 'convencional') {
          modoCoincidencia = 'convencional';
        } else if (modoUtilizado === 'semantico') {
          modoCoincidencia = 'semantico';
        } else if (hasSemanticMatch && hasLexicalMatch) {
          modoCoincidencia = 'hibrido';
        } else if (hasSemanticMatch) {
          modoCoincidencia = 'semantico';
        } else {
          modoCoincidencia = 'convencional';
        }

        const sanitizedFragment = doc.fragmentoTexto
          ? PIISanitizer.sanitize(doc.fragmentoTexto)
          : null;

        const justificationResult = await this.aiService.buildJustification({
          query: sanitizedQuery,
          documentTitle: doc.nombre,
          codigoDocumental: doc.codigo,
          tipo: doc.tipo,
          formato: doc.formato,
          anio: doc.anio,
          carpetaMadre: doc.carpetaMadre,
          documentDescription: doc.descripcion,
          fragmentoTexto: sanitizedFragment,
          numeroChunk: doc.numeroChunk,
          scoreSimilitud,
          scoreSemantico,
          scoreLexico,
          modo: modoCoincidencia,
          similarityThreshold: threshold,
          allowLlmSynthesis: index < MAX_LLM_JUSTIFICATIONS_PER_SEARCH,
        });

        const cumpleUmbral =
          modoCoincidencia === 'convencional'
            ? scoreSimilitud > 0
            : scoreSimilitud >= threshold;

        return {
          id: doc.id,
          codigo: doc.codigo || 'SIN CÓDIGO',
          nombre: doc.nombre,
          descripcion: doc.descripcion || '',
          formato: normalizeFormat(doc.formato),
          tipo: doc.tipo ?? undefined,
          anio: doc.anio ?? 0,
          rutaCompleta: doc.rutaCompleta,
          carpetaMadre: doc.carpetaMadre,
          carpetaId: doc.carpetaId,
          dropboxFileId: doc.dropboxFileId,
          estaExcluido: false,
          esVigente: true,
          scoreSimilitud,
          fragmentoTexto: sanitizedFragment,
          extractoVerificado: justificationResult.extractoVerificado,
          numeroChunk: doc.numeroChunk ?? null,
          justificacion: justificationResult.justificacion,
          evidenciaSuficiente: justificationResult.evidenciaSuficiente,
          modoCoincidencia,
          relevancia: {
            scoreSimilitud,
            scoreSemantico,
            scoreLexico,
            cumpleUmbral,
            nivelAfinidad: resolveAffinityLevel(scoreSimilitud, threshold),
          },
          createdAt: toIsoString(doc.createdAt),
          updatedAt: toIsoString(doc.updatedAt),
        };
      })
    );

    const total = Math.max(repoPage.total, data.length);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const tiempoRespuestaMs = Math.max(1, Date.now() - startedAt);

    return {
      modo: modoUtilizado,
      modoSolicitado,
      umbralSimilitud: threshold,
      total,
      count: data.length,
      tiempoRespuestaMs,
      pagination: {
        page,
        limit,
        offset,
        total,
        totalPages,
        hasNextPage: offset + data.length < total,
        hasPrevPage: offset > 0,
      },
      filters: {
        q: sanitizedQuery ?? null,
        modo: modoUtilizado,
        carpetaId: effectiveCarpetaId ?? null,
        includeSubfolders: params.includeSubfolders,
        tipo: params.tipo ?? null,
        formato: params.formato ?? null,
        anio: params.anio ?? null,
      },
      ...(isConventionalExplorer
        ? {
            currentFolder: currentFolder ?? null,
            breadcrumbs: breadcrumbs ?? [],
            carpetas: carpetas ?? [],
          }
        : {}),
      data,
    };
  }
}
