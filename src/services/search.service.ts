import { type RawDocumentVectorRow, type VectorRepository } from '../repositories/vector.repository.js';
import { type AIService } from './ai.service.js';
import { type SearchQueryDTO } from '../dtos/search.dto.js';
import { type DocumentSearchResult } from '../types/search.types.js';
import { env } from '../config/env.js';

const normalizeForMatch = (value: string | null | undefined): string =>
  (value ?? '').trim().toLowerCase();

const getLexicalMatchPriority = (query: string, doc: RawDocumentVectorRow): number => {
  const normalizedQuery = normalizeForMatch(query);
  if (!normalizedQuery) return 0;

  const normalizedCode = normalizeForMatch(doc.codigo);
  const normalizedName = normalizeForMatch(doc.nombre);

  if (normalizedCode === normalizedQuery || normalizedName === normalizedQuery) {
    return 3;
  }

  if (
    (normalizedCode.length > 0 && normalizedCode.startsWith(normalizedQuery)) ||
    normalizedName.startsWith(normalizedQuery)
  ) {
    return 2;
  }

  if (normalizedCode.length > 0 && normalizedCode.includes(normalizedQuery)) {
    return 1;
  }

  return 0;
};

const clampScore = (rawScore: number): number => {
  if (!Number.isFinite(rawScore)) return 0;
  return Math.min(1, Math.max(0, rawScore));
};

export class SearchService {
  private readonly vectorRepo: VectorRepository;
  private readonly aiService: AIService;

  constructor(vectorRepo: VectorRepository, aiService: AIService) {
    this.vectorRepo = vectorRepo;
    this.aiService = aiService;
  }

  public async searchDocuments(params: SearchQueryDTO): Promise<DocumentSearchResult[]> {
    const { q } = params;
    const modo = params.modo ?? 'semantico';
    const minSimilarity = env.SIMILARITY_THRESHOLD;

    let rawResults: RawDocumentVectorRow[];

    if (modo === 'convencional') {
      // Búsqueda léxica sobre codigo_documental, nombre y descripcion (sin consumir embeddings)
      rawResults = await this.vectorRepo.searchConventionalDocuments(params, minSimilarity);
    } else {
      // 1. Obtener embedding de consulta asimétrico RETRIEVAL_QUERY con caché LRU (RF-02)
      const queryVector = await this.aiService.generateEmbedding(q, {
        taskType: 'RETRIEVAL_QUERY',
      });

      // 2. Consulta de similitud vectorial deduplicada por documento (DISTINCT ON) + umbral >= 65%
      const vectorResults = await this.vectorRepo.searchSimilarDocuments(
        queryVector,
        params,
        minSimilarity
      );

      // Refuerzo determinista de prioridad para coincidencias exactas o por prefijo en código/título
      rawResults = [...vectorResults].sort((a, b) => {
        const priorityDiff =
          getLexicalMatchPriority(q, b) - getLexicalMatchPriority(q, a);
        if (priorityDiff !== 0) return priorityDiff;

        const scoreA =
          typeof a.scoreSimilitud === 'number'
            ? a.scoreSimilitud
            : parseFloat(String(a.scoreSimilitud));
        const scoreB =
          typeof b.scoreSimilitud === 'number'
            ? b.scoreSimilitud
            : parseFloat(String(b.scoreSimilitud));
        return scoreB - scoreA;
      });
    }

    // 3. Filtrado estricto >= umbral (65%) y justificación sin alucinaciones (RF-05, Regla IA-02)
    const mappedResults = await Promise.all(
      rawResults.map(async (doc) => {
        const parsedScore =
          typeof doc.scoreSimilitud === 'number'
            ? doc.scoreSimilitud
            : parseFloat(String(doc.scoreSimilitud));

        const boostedScore =
          modo === 'semantico'
            ? this.applyCodeTitleBoost(parsedScore, getLexicalMatchPriority(q, doc))
            : parsedScore;

        const formattedScore = parseFloat(clampScore(boostedScore).toFixed(4));

        if (formattedScore < minSimilarity) {
          return null;
        }

        const justificacion = await this.aiService.buildJustification(
          q,
          doc.nombre,
          doc.descripcion,
          doc.fragmentoTexto
        );

        return {
          id: doc.id,
          codigo: doc.codigo || 'SIN CÓDIGO',
          nombre: doc.nombre,
          descripcion: doc.descripcion || '',
          formato: doc.formato as DocumentSearchResult['formato'],
          anio: doc.anio || 0,
          rutaCompleta: doc.rutaCompleta,
          carpetaMadre: doc.carpetaMadre,
          scoreSimilitud: formattedScore,
          justificacion,
        };
      })
    );

    return mappedResults.filter((item): item is NonNullable<typeof item> => item !== null);
  }

  private applyCodeTitleBoost(baseScore: number, priority: number): number {
    const safeBase = Number.isFinite(baseScore) ? baseScore : 0;
    if (priority === 3) return Math.max(safeBase, 0.99);
    if (priority === 2) return Math.min(1, Math.max(safeBase + 0.25, 0.92));
    if (priority === 1) return Math.min(1, Math.max(safeBase + 0.15, 0.85));
    return safeBase;
  }
}
