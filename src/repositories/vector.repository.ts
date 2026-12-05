import { type PrismaClient } from '@prisma/client';
import { type SearchQueryDTO } from '../dtos/search.dto.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';

export interface RawDocumentVectorRow {
  id: string;
  codigo: string | null;
  nombre: string;
  descripcion: string | null;
  formato: string;
  anio: number | null;
  rutaCompleta: string;
  carpetaMadre: string;
  fragmentoTexto: string | null;
  scoreSimilitud: number;
}

export interface VectorStoreHealth {
  pgvectorInstalled: boolean;
  pgvectorVersion: string | null;
  hnswIndexReady: boolean;
  hnswIndexName: string | null;
  totalVectors: number;
  vectorizedDocuments: number;
}

export interface DocumentVectorChunkInput {
  numeroChunk: number;
  fragmentoTexto: string;
  embedding: number[];
}

interface ExtensionHealthRow {
  extname: string;
  extversion: string;
}

interface IndexHealthRow {
  indexname: string;
  indexdef: string;
}

interface VectorStatsRow {
  totalVectors: bigint | number;
  vectorizedDocuments: bigint | number;
}

export class VectorRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  /**
   * Valida y serializa un vector numérico al literal esperado por pgvector ([v1,v2,...]).
   */
  private formatVectorLiteral(embedding: number[]): string {
    if (!Array.isArray(embedding) || embedding.length !== env.EMBEDDING_DIMENSION) {
      throw new AppError(
        `Dimensión de embedding inválida: se esperaban ${env.EMBEDDING_DIMENSION} componentes`,
        400
      );
    }

    for (const value of embedding) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new AppError('El vector de embedding contiene valores no finitos o inválidos', 400);
      }
    }

    return `[${embedding.join(',')}]`;
  }

  /**
   * Escapa comodines de LIKE/ILIKE usando `!` como carácter de escape seguro.
   */
  private escapeLikePattern(value: string): string {
    return value.replace(/[!%_]/g, (char) => `!${char}`);
  }

  /**
   * Ejecuta búsqueda vectorial deduplicada por documento (`DISTINCT ON (d.id)`) usando distancia coseno (<=>),
   * devolviendo únicamente el mejor chunk por documento que cumpla el umbral mínimo de similitud (por defecto 65%),
   * impulsando coincidencias exactas o por prefijo en `codigo_documental` / `nombre`
   * y aplicando filtros facetados estructurados (RF-02).
   */
  public async searchSimilarDocuments(
    queryVector: number[],
    params: SearchQueryDTO,
    minSimilarity = env.SIMILARITY_THRESHOLD
  ): Promise<RawDocumentVectorRow[]> {
    const { q, tipo, formato, anio, carpetaId, limit, offset } = params;
    const vectorString = this.formatVectorLiteral(queryVector);
    const exactQuery = q.trim();
    const escapedQuery = this.escapeLikePattern(exactQuery);
    const prefixPattern = `${escapedQuery}%`;
    const containsPattern = `%${escapedQuery}%`;

    return this.prisma.$queryRaw<RawDocumentVectorRow[]>`
      SELECT
        scored.id,
        scored.codigo,
        scored.nombre,
        scored.descripcion,
        scored.formato,
        scored.anio,
        scored."rutaCompleta",
        scored."carpetaMadre",
        scored."fragmentoTexto",
        scored."scoreSimilitud"
      FROM (
        SELECT
          ranked.id,
          ranked.codigo,
          ranked.nombre,
          ranked.descripcion,
          ranked.formato,
          ranked.anio,
          ranked."rutaCompleta",
          ranked."carpetaMadre",
          ranked."fragmentoTexto",
          ranked."matchPriority",
          LEAST(
            1.0,
            GREATEST(
              ranked."vectorScore",
              CASE
                WHEN ranked."matchPriority" = 3 THEN 0.99
                WHEN ranked."matchPriority" = 2 THEN GREATEST(ranked."vectorScore" + 0.25, 0.92)
                WHEN ranked."matchPriority" = 1 THEN GREATEST(ranked."vectorScore" + 0.15, 0.85)
                ELSE ranked."vectorScore"
              END
            )
          )::double precision AS "scoreSimilitud"
        FROM (
          SELECT DISTINCT ON (d.id)
            d.id,
            d.codigo_documental AS "codigo",
            d.nombre,
            d.descripcion,
            d.formato,
            d.anio,
            d.ruta_completa AS "rutaCompleta",
            c.nombre AS "carpetaMadre",
            dv.fragmento_texto AS "fragmentoTexto",
            (1 - (dv.embedding <=> ${vectorString}::vector))::double precision AS "vectorScore",
            CASE
              WHEN d.codigo_documental IS NOT NULL
                AND LOWER(TRIM(d.codigo_documental)) = LOWER(${exactQuery}) THEN 3
              WHEN LOWER(TRIM(d.nombre)) = LOWER(${exactQuery}) THEN 3
              WHEN d.codigo_documental IS NOT NULL
                AND d.codigo_documental ILIKE ${prefixPattern} ESCAPE '!' THEN 2
              WHEN d.nombre ILIKE ${prefixPattern} ESCAPE '!' THEN 2
              WHEN d.codigo_documental IS NOT NULL
                AND d.codigo_documental ILIKE ${containsPattern} ESCAPE '!' THEN 1
              ELSE 0
            END AS "matchPriority"
          FROM documentos d
          INNER JOIN carpetas c ON d.carpeta_id = c.id
          INNER JOIN documento_vector dv ON dv.documento_id = d.id
          WHERE (${tipo ?? null}::text IS NULL OR LOWER(COALESCE(d.tipo, '')) = LOWER(${tipo ?? null}))
            AND (${formato ?? null}::text IS NULL OR LOWER(d.formato) = LOWER(${formato ?? null}))
            AND (${anio ?? null}::int IS NULL OR d.anio = ${anio ?? null})
            AND (${carpetaId ?? null}::uuid IS NULL OR d.carpeta_id = ${carpetaId ?? null}::uuid)
          ORDER BY d.id, (dv.embedding <=> ${vectorString}::vector) ASC
        ) AS ranked
      ) AS scored
      WHERE scored."scoreSimilitud" >= ${minSimilarity}::double precision
      ORDER BY scored."matchPriority" DESC, scored."scoreSimilitud" DESC
      LIMIT ${limit} OFFSET ${offset};
    `;
  }

  /**
   * Ejecuta búsqueda léxica convencional sobre `documentos` (`codigo_documental`, `nombre`, `descripcion`)
   * combinando `ILIKE` y Full-Text Search en español (`to_tsvector('spanish', ...)`),
   * devolviendo exactamente 1 fila por documento que cumpla el umbral mínimo de similitud.
   */
  public async searchConventionalDocuments(
    params: SearchQueryDTO,
    minSimilarity = env.SIMILARITY_THRESHOLD
  ): Promise<RawDocumentVectorRow[]> {
    const { q, tipo, formato, anio, carpetaId, limit, offset } = params;
    const exactQuery = q.trim();
    const escapedQuery = this.escapeLikePattern(exactQuery);
    const prefixPattern = `${escapedQuery}%`;
    const containsPattern = `%${escapedQuery}%`;

    return this.prisma.$queryRaw<RawDocumentVectorRow[]>`
      SELECT
        scored.id,
        scored.codigo,
        scored.nombre,
        scored.descripcion,
        scored.formato,
        scored.anio,
        scored."rutaCompleta",
        scored."carpetaMadre",
        scored."fragmentoTexto",
        scored."scoreSimilitud"
      FROM (
        SELECT
          d.id,
          d.codigo_documental AS "codigo",
          d.nombre,
          d.descripcion,
          d.formato,
          d.anio,
          d.ruta_completa AS "rutaCompleta",
          c.nombre AS "carpetaMadre",
          NULL::text AS "fragmentoTexto",
          d.updated_at AS "updatedAt",
          LEAST(
            1.0,
            GREATEST(
              CASE
                WHEN d.codigo_documental IS NOT NULL
                  AND LOWER(TRIM(d.codigo_documental)) = LOWER(${exactQuery}) THEN 1.0
                WHEN LOWER(TRIM(d.nombre)) = LOWER(${exactQuery}) THEN 0.98
                WHEN d.codigo_documental IS NOT NULL
                  AND d.codigo_documental ILIKE ${prefixPattern} ESCAPE '!' THEN 0.95
                WHEN d.nombre ILIKE ${prefixPattern} ESCAPE '!' THEN 0.90
                WHEN d.codigo_documental IS NOT NULL
                  AND d.codigo_documental ILIKE ${containsPattern} ESCAPE '!' THEN 0.85
                WHEN d.nombre ILIKE ${containsPattern} ESCAPE '!' THEN 0.80
                WHEN COALESCE(d.descripcion, '') ILIKE ${containsPattern} ESCAPE '!' THEN 0.72
                ELSE 0.65
              END,
              ts_rank(
                to_tsvector(
                  'spanish',
                  COALESCE(d.codigo_documental, '') || ' ' || d.nombre || ' ' || COALESCE(d.descripcion, '')
                ),
                plainto_tsquery('spanish', ${exactQuery})
              )::double precision
            )
          )::double precision AS "scoreSimilitud"
        FROM documentos d
        INNER JOIN carpetas c ON d.carpeta_id = c.id
        WHERE (
          COALESCE(d.codigo_documental, '') ILIKE ${containsPattern} ESCAPE '!'
          OR d.nombre ILIKE ${containsPattern} ESCAPE '!'
          OR COALESCE(d.descripcion, '') ILIKE ${containsPattern} ESCAPE '!'
          OR to_tsvector(
               'spanish',
               COALESCE(d.codigo_documental, '') || ' ' || d.nombre || ' ' || COALESCE(d.descripcion, '')
             ) @@ plainto_tsquery('spanish', ${exactQuery})
        )
          AND (${tipo ?? null}::text IS NULL OR LOWER(COALESCE(d.tipo, '')) = LOWER(${tipo ?? null}))
          AND (${formato ?? null}::text IS NULL OR LOWER(d.formato) = LOWER(${formato ?? null}))
          AND (${anio ?? null}::int IS NULL OR d.anio = ${anio ?? null})
          AND (${carpetaId ?? null}::uuid IS NULL OR d.carpeta_id = ${carpetaId ?? null}::uuid)
      ) AS scored
      WHERE scored."scoreSimilitud" >= ${minSimilarity}::double precision
      ORDER BY scored."scoreSimilitud" DESC, scored."updatedAt" DESC
      LIMIT ${limit} OFFSET ${offset};
    `;
  }

  /**
   * Verifica la salud del almacén vectorial en PostgreSQL:
   * extensión pgvector, índice HNSW sobre documento_vector, total de fragmentos y documentos vectorizados.
   */
  public async checkVectorStoreHealth(): Promise<VectorStoreHealth> {
    const [extensionRows, indexRows, statsRows] = await Promise.all([
      this.prisma.$queryRaw<ExtensionHealthRow[]>`
        SELECT extname, extversion
        FROM pg_extension
        WHERE extname = 'vector'
        LIMIT 1;
      `,
      this.prisma.$queryRaw<IndexHealthRow[]>`
        SELECT indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = ANY(current_schemas(false))
          AND tablename = 'documento_vector'
          AND indexdef ILIKE '%USING hnsw%'
        ORDER BY (indexname = 'idx_documento_vector_embedding_hnsw') DESC, indexname ASC
        LIMIT 1;
      `,
      this.prisma.$queryRaw<VectorStatsRow[]>`
        SELECT
          COUNT(*)::bigint AS "totalVectors",
          COUNT(DISTINCT documento_id)::bigint AS "vectorizedDocuments"
        FROM documento_vector;
      `,
    ]);

    const vectorExt = extensionRows[0];
    const hnswIndex = indexRows[0];
    const stats = statsRows[0];

    return {
      pgvectorInstalled: Boolean(vectorExt),
      pgvectorVersion: vectorExt?.extversion ?? null,
      hnswIndexReady: Boolean(hnswIndex),
      hnswIndexName: hnswIndex?.indexname ?? null,
      totalVectors: Number(stats?.totalVectors ?? 0),
      vectorizedDocuments: Number(stats?.vectorizedDocuments ?? 0),
    };
  }

  /**
   * Reemplaza atómicamente los vectores de un documento dentro de una transacción Prisma,
   * eliminando los fragmentos previos e insertando los nuevos mediante consultas parametrizadas con ::vector.
   */
  public async replaceDocumentVectors(
    documentoId: string,
    chunks: DocumentVectorChunkInput[]
  ): Promise<number> {
    const preparedChunks = chunks.map((chunk) => {
      if (!Number.isInteger(chunk.numeroChunk) || chunk.numeroChunk < 0) {
        throw new AppError('numeroChunk debe ser un entero no negativo', 400);
      }

      return {
        numeroChunk: chunk.numeroChunk,
        fragmentoTexto: chunk.fragmentoTexto,
        vectorLiteral: this.formatVectorLiteral(chunk.embedding),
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

        return insertedCount;
      },
      { timeout: 30000 }
    );
  }
}
