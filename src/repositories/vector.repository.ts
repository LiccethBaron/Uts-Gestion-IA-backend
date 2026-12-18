import { Prisma, type PrismaClient } from '@prisma/client';
import { type SearchQueryDTO } from '../dtos/search.dto.js';
import {
  type SearchFolderBreadcrumb,
  type SearchFolderItem,
} from '../types/search.types.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';

export interface RawDocumentSearchRow {
  id: string;
  carpetaId: string;
  codigo: string | null;
  dropboxFileId: string;
  nombre: string;
  descripcion: string | null;
  formato: string;
  tipo: string | null;
  anio: number | null;
  rutaCompleta: string;
  carpetaMadre: string;
  createdAt: Date;
  updatedAt: Date;
  fragmentoTexto: string | null;
  numeroChunk: number | null;
  scoreSemantico: number | null;
  scoreLexico: number | null;
  scoreSimilitud: number;
}

/** Alias conservado por compatibilidad con consumidores existentes. */
export type RawDocumentVectorRow = RawDocumentSearchRow;

export interface SearchFilterCriteria {
  carpetaId?: string;
  includeSubfolders?: boolean;
  tipo?: string;
  formato?: string;
  anio?: number;
}

export interface RepositorySearchPage {
  items: RawDocumentSearchRow[];
  total: number;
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

interface CountRow {
  total: number;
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

const SPANISH_STOPWORDS = new Set([
  'de',
  'la',
  'el',
  'en',
  'y',
  'o',
  'a',
  'los',
  'las',
  'un',
  'una',
  'unos',
  'unas',
  'del',
  'al',
  'por',
  'para',
  'con',
  'sin',
  'sobre',
  'que',
  'como',
  'su',
  'sus',
  'se',
  'es',
  'son',
]);

/**
 * Escapa comodines de LIKE/ILIKE usando `!` como carácter de escape seguro.
 */
const escapeLikePattern = (term: string): string => term.replace(/[!%_]/g, (char) => `!${char}`);

const extractSearchTokens = (queryText: string): string[] => {
  const rawTokens = queryText
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑüÜ-]+|[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑüÜ-]+$/g, ''))
    .filter((t) => t.length >= 2);

  const meaningful = rawTokens.filter((t) => !SPANISH_STOPWORDS.has(t.toLowerCase()));
  const selected = meaningful.length > 0 ? meaningful : rawTokens;

  return Array.from(new Set(selected.map((t) => t.toLowerCase()))).slice(0, 8);
};

const normalizeFolderItem = (row: SearchFolderItem): SearchFolderItem => ({
  id: row.id,
  carpetaPadreId: row.carpetaPadreId ?? null,
  nombre: row.nombre,
  rutaCompleta: row.rutaCompleta,
  totalSubcarpetas: Number(row.totalSubcarpetas ?? 0),
  totalDocumentos: Number(row.totalDocumentos ?? 0),
  totalDocumentosRecursivo: Number(row.totalDocumentosRecursivo ?? 0),
});

export class VectorRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  /**
   * Valida dimensión institucional y serializa un vector numérico al literal esperado por pgvector ([v1,v2,...]).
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

  private buildDocumentFilterSql(filters: SearchFilterCriteria): Prisma.Sql {
    const clauses: Prisma.Sql[] = [Prisma.sql`TRUE`];

    if (filters.carpetaId) {
      if (filters.includeSubfolders) {
        clauses.push(Prisma.sql`(
          d.carpeta_id = ${filters.carpetaId}::uuid
          OR EXISTS (
            SELECT 1
            FROM carpetas cf
            WHERE cf.id = ${filters.carpetaId}::uuid
              AND starts_with(LOWER(d.ruta_completa), LOWER(RTRIM(cf.ruta_completa, '/') || '/'))
          )
        )`);
      } else {
        clauses.push(Prisma.sql`d.carpeta_id = ${filters.carpetaId}::uuid`);
      }
    }

    if (filters.tipo) {
      const pattern = `%${escapeLikePattern(filters.tipo)}%`;
      clauses.push(Prisma.sql`COALESCE(d.tipo, '') ILIKE ${pattern} ESCAPE '!'`);
    }

    if (filters.formato) {
      clauses.push(Prisma.sql`LOWER(d.formato) = LOWER(${filters.formato})`);
    }

    if (filters.anio !== undefined) {
      clauses.push(Prisma.sql`d.anio = ${filters.anio}::int`);
    }

    return Prisma.join(clauses, ' AND ');
  }

  private buildTokenMatchCondition(
    tokens: string[],
    includeChunkColumn: boolean
  ): Prisma.Sql {
    if (tokens.length === 0) {
      return Prisma.sql`FALSE`;
    }

    const tokenChecks = tokens.map((token) => {
      const pattern = `%${escapeLikePattern(token)}%`;
      if (includeChunkColumn) {
        return Prisma.sql`(
          d.nombre ILIKE ${pattern} ESCAPE '!'
          OR COALESCE(d.codigo_documental, '') ILIKE ${pattern} ESCAPE '!'
          OR COALESCE(d.descripcion, '') ILIKE ${pattern} ESCAPE '!'
          OR COALESCE(d.tipo, '') ILIKE ${pattern} ESCAPE '!'
          OR d.ruta_completa ILIKE ${pattern} ESCAPE '!'
          OR COALESCE(chunk.fragmento_texto, '') ILIKE ${pattern} ESCAPE '!'
        )`;
      }

      return Prisma.sql`(
        d.nombre ILIKE ${pattern} ESCAPE '!'
        OR COALESCE(d.codigo_documental, '') ILIKE ${pattern} ESCAPE '!'
        OR COALESCE(d.descripcion, '') ILIKE ${pattern} ESCAPE '!'
        OR COALESCE(d.tipo, '') ILIKE ${pattern} ESCAPE '!'
        OR d.ruta_completa ILIKE ${pattern} ESCAPE '!'
      )`;
    });

    return Prisma.join(tokenChecks, ' OR ');
  }

  private buildTokenCoverageRatioSql(
    tokens: string[],
    includeChunkColumn: boolean
  ): Prisma.Sql {
    if (tokens.length === 0) {
      return Prisma.sql`0.0::double precision`;
    }

    const tokenScores = tokens.map((token) => {
      const pattern = `%${escapeLikePattern(token)}%`;
      if (includeChunkColumn) {
        return Prisma.sql`(CASE WHEN (
          d.nombre ILIKE ${pattern} ESCAPE '!'
          OR COALESCE(d.codigo_documental, '') ILIKE ${pattern} ESCAPE '!'
          OR COALESCE(d.descripcion, '') ILIKE ${pattern} ESCAPE '!'
          OR COALESCE(d.tipo, '') ILIKE ${pattern} ESCAPE '!'
          OR d.ruta_completa ILIKE ${pattern} ESCAPE '!'
          OR COALESCE(chunk.fragmento_texto, '') ILIKE ${pattern} ESCAPE '!'
        ) THEN 1.0 ELSE 0.0 END)`;
      }

      return Prisma.sql`(CASE WHEN (
        d.nombre ILIKE ${pattern} ESCAPE '!'
        OR COALESCE(d.codigo_documental, '') ILIKE ${pattern} ESCAPE '!'
        OR COALESCE(d.descripcion, '') ILIKE ${pattern} ESCAPE '!'
        OR COALESCE(d.tipo, '') ILIKE ${pattern} ESCAPE '!'
        OR d.ruta_completa ILIKE ${pattern} ESCAPE '!'
      ) THEN 1.0 ELSE 0.0 END)`;
    });

    const sumSql = Prisma.join(tokenScores, ' + ');
    return Prisma.sql`((${sumSql})::double precision / ${tokens.length}::double precision)`;
  }

  private buildChunkTokenMatchCondition(tokens: string[]): Prisma.Sql {
    if (tokens.length === 0) {
      return Prisma.sql`FALSE`;
    }
    const checks = tokens.map((token) => {
      const pattern = `%${escapeLikePattern(token)}%`;
      return Prisma.sql`dv.fragmento_texto ILIKE ${pattern} ESCAPE '!'`;
    });
    return Prisma.join(checks, ' OR ');
  }

  /**
   * Resuelve una carpeta por ID (o la carpeta raíz institucional si no se indica ID)
   * junto con conteos de subcarpetas directas, documentos directos y documentos recursivos.
   */
  public async findFolderByIdWithCounts(folderId?: string): Promise<SearchFolderItem | null> {
    const whereClause = folderId
      ? Prisma.sql`c.id = ${folderId}::uuid`
      : Prisma.sql`c.carpeta_padre_id IS NULL`;

    const rows = await this.prisma.$queryRaw<SearchFolderItem[]>(Prisma.sql`
      SELECT
        c.id,
        c.carpeta_padre_id AS "carpetaPadreId",
        c.nombre,
        c.ruta_completa AS "rutaCompleta",
        (SELECT COUNT(*)::int FROM carpetas sc WHERE sc.carpeta_padre_id = c.id) AS "totalSubcarpetas",
        (SELECT COUNT(*)::int FROM documentos d WHERE d.carpeta_id = c.id) AS "totalDocumentos",
        (
          SELECT COUNT(*)::int
          FROM documentos d
          WHERE d.carpeta_id = c.id
             OR starts_with(LOWER(d.ruta_completa), LOWER(RTRIM(c.ruta_completa, '/') || '/'))
        ) AS "totalDocumentosRecursivo"
      FROM carpetas c
      WHERE ${whereClause}
      ORDER BY c.ruta_completa ASC
      LIMIT 1;
    `);

    return rows[0] ? normalizeFolderItem(rows[0]) : null;
  }

  /**
   * Obtiene la ruta jerárquica (migas de pan) ordenada desde la raíz hasta la carpeta indicada.
   */
  public async findFolderBreadcrumbs(folderId: string): Promise<SearchFolderBreadcrumb[]> {
    return this.prisma.$queryRaw<SearchFolderBreadcrumb[]>(Prisma.sql`
      WITH RECURSIVE trail AS (
        SELECT id, carpeta_padre_id, nombre, ruta_completa, 0 AS depth
        FROM carpetas
        WHERE id = ${folderId}::uuid
        UNION ALL
        SELECT p.id, p.carpeta_padre_id, p.nombre, p.ruta_completa, t.depth + 1
        FROM carpetas p
        INNER JOIN trail t ON t.carpeta_padre_id = p.id
      )
      SELECT
        id,
        carpeta_padre_id AS "carpetaPadreId",
        nombre,
        ruta_completa AS "rutaCompleta"
      FROM trail
      ORDER BY depth DESC;
    `);
  }

  /**
   * Lista las subcarpetas directas de una carpeta padre en orden alfabético estilo Dropbox,
   * incluyendo conteos de subcarpetas y documentos (directos y en todo el subárbol).
   */
  public async findDirectChildFolders(parentFolderId: string): Promise<SearchFolderItem[]> {
    const rows = await this.prisma.$queryRaw<SearchFolderItem[]>(Prisma.sql`
      SELECT
        c.id,
        c.carpeta_padre_id AS "carpetaPadreId",
        c.nombre,
        c.ruta_completa AS "rutaCompleta",
        (SELECT COUNT(*)::int FROM carpetas sc WHERE sc.carpeta_padre_id = c.id) AS "totalSubcarpetas",
        (SELECT COUNT(*)::int FROM documentos d WHERE d.carpeta_id = c.id) AS "totalDocumentos",
        (
          SELECT COUNT(*)::int
          FROM documentos d
          WHERE d.carpeta_id = c.id
             OR starts_with(LOWER(d.ruta_completa), LOWER(RTRIM(c.ruta_completa, '/') || '/'))
        ) AS "totalDocumentosRecursivo"
      FROM carpetas c
      WHERE c.carpeta_padre_id = ${parentFolderId}::uuid
      ORDER BY c.nombre ASC;
    `);

    return rows.map(normalizeFolderItem);
  }

  /**
   * Busca carpetas cuyo nombre o ruta coincida con el texto consultado en modo convencional
   * (acotado al subárbol de `scopeFolderId` si el usuario está navegando dentro de una carpeta).
   */
  public async searchMatchingFolders(
    queryText: string,
    scopeFolderId?: string,
    limit = 50
  ): Promise<SearchFolderItem[]> {
    const cleanQuery = queryText.trim();
    if (!cleanQuery) return [];

    const escapedPhrase = escapeLikePattern(cleanQuery);
    const phrasePattern = `%${escapedPhrase}%`;
    const prefixPattern = `${escapedPhrase}%`;
    const tokens = extractSearchTokens(cleanQuery);

    const tokenChecks =
      tokens.length > 0
        ? Prisma.join(
            tokens.map((token) => {
              const p = `%${escapeLikePattern(token)}%`;
              return Prisma.sql`c.nombre ILIKE ${p} ESCAPE '!'`;
            }),
            ' AND '
          )
        : Prisma.sql`FALSE`;

    const scopeClause = scopeFolderId
      ? Prisma.sql`EXISTS (
          SELECT 1
          FROM carpetas cf
          WHERE cf.id = ${scopeFolderId}::uuid
            AND starts_with(LOWER(c.ruta_completa), LOWER(RTRIM(cf.ruta_completa, '/') || '/'))
        )`
      : Prisma.sql`c.carpeta_padre_id IS NOT NULL`;

    const rows = await this.prisma.$queryRaw<SearchFolderItem[]>(Prisma.sql`
      SELECT
        c.id,
        c.carpeta_padre_id AS "carpetaPadreId",
        c.nombre,
        c.ruta_completa AS "rutaCompleta",
        (SELECT COUNT(*)::int FROM carpetas sc WHERE sc.carpeta_padre_id = c.id) AS "totalSubcarpetas",
        (SELECT COUNT(*)::int FROM documentos d WHERE d.carpeta_id = c.id) AS "totalDocumentos",
        (
          SELECT COUNT(*)::int
          FROM documentos d
          WHERE d.carpeta_id = c.id
             OR starts_with(LOWER(d.ruta_completa), LOWER(RTRIM(c.ruta_completa, '/') || '/'))
        ) AS "totalDocumentosRecursivo"
      FROM carpetas c
      WHERE ${scopeClause}
        AND (
          c.nombre ILIKE ${phrasePattern} ESCAPE '!'
          OR (${tokenChecks})
        )
      ORDER BY
        CASE
          WHEN LOWER(TRIM(c.nombre)) = LOWER(${cleanQuery}) THEN 3
          WHEN c.nombre ILIKE ${prefixPattern} ESCAPE '!' THEN 2
          WHEN c.nombre ILIKE ${phrasePattern} ESCAPE '!' THEN 1
          ELSE 0
        END DESC,
        c.nombre ASC
      LIMIT ${limit}::int;
    `);

    return rows.map(normalizeFolderItem);
  }

  /**
   * Búsqueda semántica mediante pgvector (`<=>` distancia coseno):
   * - Agrupa fragmentos por documento y elige únicamente el mejor chunk por documento (sin duplicados).
   * - Conserva el refuerzo determinista para coincidencias exactas o por prefijo en `codigo_documental` / `nombre`.
   * - Aplica `similarityThreshold` (Regla IA-02, por defecto 0.60) y retorna `fragmentoTexto`, `numeroChunk` y `total` real.
   */
  public async searchSemanticDocuments(
    queryVector: number[],
    filters: SearchFilterCriteria,
    similarityThreshold: number,
    limit: number,
    offset: number,
    queryText?: string
  ): Promise<RepositorySearchPage> {
    const vectorString = this.formatVectorLiteral(queryVector);
    const whereFilters = this.buildDocumentFilterSql(filters);
    const exactQuery = queryText?.trim() ?? '';
    const hasQueryText = exactQuery.length > 0;
    const escapedQuery = hasQueryText ? escapeLikePattern(exactQuery) : '';
    const prefixPattern = `${escapedQuery}%`;
    const containsPattern = `%${escapedQuery}%`;

    const matchPrioritySql = hasQueryText
      ? Prisma.sql`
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
          END
        `
      : Prisma.sql`0`;

    const baseCte = Prisma.sql`
      WITH ranked_chunks AS (
        SELECT
          d.id,
          d.carpeta_id AS "carpetaId",
          d.codigo_documental AS "codigo",
          d.dropbox_file_id AS "dropboxFileId",
          d.nombre,
          d.descripcion,
          d.formato,
          d.tipo,
          d.anio,
          d.ruta_completa AS "rutaCompleta",
          c.nombre AS "carpetaMadre",
          d.created_at AS "createdAt",
          d.updated_at AS "updatedAt",
          dv.fragmento_texto AS "fragmentoTexto",
          dv.numero_chunk AS "numeroChunk",
          GREATEST(0.0, LEAST(1.0, (1 - (dv.embedding <=> ${vectorString}::vector))))::double precision AS "scoreSemantico",
          (${matchPrioritySql})::int AS "matchPriority",
          ROW_NUMBER() OVER (
            PARTITION BY d.id
            ORDER BY (dv.embedding <=> ${vectorString}::vector) ASC, dv.numero_chunk ASC
          ) AS rn
        FROM documentos d
        INNER JOIN carpetas c ON d.carpeta_id = c.id
        INNER JOIN documento_vector dv ON dv.documento_id = d.id
        WHERE ${whereFilters}
      ),
      scored_per_doc AS (
        SELECT
          id,
          "carpetaId",
          "codigo",
          "dropboxFileId",
          nombre,
          descripcion,
          formato,
          tipo,
          anio,
          "rutaCompleta",
          "carpetaMadre",
          "createdAt",
          "updatedAt",
          "fragmentoTexto",
          "numeroChunk",
          "scoreSemantico",
          NULL::double precision AS "scoreLexico",
          "matchPriority",
          LEAST(
            1.0,
            GREATEST(
              "scoreSemantico",
              CASE
                WHEN "matchPriority" = 3 THEN 0.99
                WHEN "matchPriority" = 2 THEN GREATEST("scoreSemantico" + 0.25, 0.92)
                WHEN "matchPriority" = 1 THEN GREATEST("scoreSemantico" + 0.15, 0.85)
                ELSE "scoreSemantico"
              END
            )
          )::double precision AS "scoreSimilitud"
        FROM ranked_chunks
        WHERE rn = 1
      ),
      best_per_doc AS (
        SELECT *
        FROM scored_per_doc
        WHERE "scoreSimilitud" >= ${similarityThreshold}::double precision
      )
    `;

    const [items, countRows] = await Promise.all([
      this.prisma.$queryRaw<RawDocumentSearchRow[]>(Prisma.sql`
        ${baseCte}
        SELECT
          id,
          "carpetaId",
          "codigo",
          "dropboxFileId",
          nombre,
          descripcion,
          formato,
          tipo,
          anio,
          "rutaCompleta",
          "carpetaMadre",
          "createdAt",
          "updatedAt",
          "fragmentoTexto",
          "numeroChunk",
          "scoreSemantico",
          "scoreLexico",
          "scoreSimilitud"
        FROM best_per_doc
        ORDER BY "matchPriority" DESC, "scoreSimilitud" DESC, nombre ASC, id ASC
        LIMIT ${limit}::int OFFSET ${offset}::int;
      `),
      this.prisma.$queryRaw<CountRow[]>(Prisma.sql`
        ${baseCte}
        SELECT COUNT(*)::int AS total
        FROM best_per_doc;
      `),
    ]);

    return {
      items,
      total: Number(countRows[0]?.total ?? 0),
    };
  }

  /**
   * Búsqueda convencional por palabras clave (PostgreSQL Full-Text Search + coincidencias ILIKE)
   * y/o navegación de carpetas/filtros estructurados. Funciona incluso cuando los documentos no tienen vectores.
   * Garantiza 1 solo resultado por documento y retorna el mejor fragmento coincidente si existe.
   */
  public async searchConventionalDocuments(
    queryText: string | undefined,
    filters: SearchFilterCriteria,
    limit: number,
    offset: number
  ): Promise<RepositorySearchPage> {
    const whereFilters = this.buildDocumentFilterSql(filters);
    const cleanQuery = queryText?.trim();

    if (!cleanQuery) {
      const [items, countRows] = await Promise.all([
        this.prisma.$queryRaw<RawDocumentSearchRow[]>(Prisma.sql`
          SELECT
            d.id,
            d.carpeta_id AS "carpetaId",
            d.codigo_documental AS "codigo",
            d.dropbox_file_id AS "dropboxFileId",
            d.nombre,
            d.descripcion,
            d.formato,
            d.tipo,
            d.anio,
            d.ruta_completa AS "rutaCompleta",
            c.nombre AS "carpetaMadre",
            d.created_at AS "createdAt",
            d.updated_at AS "updatedAt",
            chunk.fragmento_texto AS "fragmentoTexto",
            chunk.numero_chunk AS "numeroChunk",
            NULL::double precision AS "scoreSemantico",
            1.0::double precision AS "scoreLexico",
            1.0::double precision AS "scoreSimilitud"
          FROM documentos d
          INNER JOIN carpetas c ON d.carpeta_id = c.id
          LEFT JOIN LATERAL (
            SELECT dv.fragmento_texto, dv.numero_chunk
            FROM documento_vector dv
            WHERE dv.documento_id = d.id
            ORDER BY dv.numero_chunk ASC
            LIMIT 1
          ) chunk ON TRUE
          WHERE ${whereFilters}
          ORDER BY d.nombre ASC, d.id ASC
          LIMIT ${limit}::int OFFSET ${offset}::int;
        `),
        this.prisma.$queryRaw<CountRow[]>(Prisma.sql`
          SELECT COUNT(*)::int AS total
          FROM documentos d
          INNER JOIN carpetas c ON d.carpeta_id = c.id
          WHERE ${whereFilters};
        `),
      ]);

      return {
        items,
        total: Number(countRows[0]?.total ?? 0),
      };
    }

    const tokens = extractSearchTokens(cleanQuery);
    const phrasePattern = `%${escapeLikePattern(cleanQuery)}%`;
    const tokenMatchSql = this.buildTokenMatchCondition(tokens, true);
    const tokenCoverageSql = this.buildTokenCoverageRatioSql(tokens, true);
    const chunkTokenMatchSql = this.buildChunkTokenMatchCondition(tokens);

    const baseCte = Prisma.sql`
      WITH matched_docs AS (
        SELECT
          d.id,
          d.carpeta_id AS "carpetaId",
          d.codigo_documental AS "codigo",
          d.dropbox_file_id AS "dropboxFileId",
          d.nombre,
          d.descripcion,
          d.formato,
          d.tipo,
          d.anio,
          d.ruta_completa AS "rutaCompleta",
          c.nombre AS "carpetaMadre",
          d.created_at AS "createdAt",
          d.updated_at AS "updatedAt",
          chunk.fragmento_texto AS "fragmentoTexto",
          chunk.numero_chunk AS "numeroChunk",
          NULL::double precision AS "scoreSemantico",
          LEAST(
            1.0,
            GREATEST(
              CASE WHEN LOWER(TRIM(COALESCE(d.codigo_documental, ''))) = LOWER(${cleanQuery}) THEN 1.0 ELSE 0.0 END,
              CASE WHEN COALESCE(d.codigo_documental, '') ILIKE ${phrasePattern} ESCAPE '!' THEN 0.94 ELSE 0.0 END,
              CASE WHEN d.nombre ILIKE ${phrasePattern} ESCAPE '!' THEN 0.90 ELSE 0.0 END,
              CASE WHEN COALESCE(d.descripcion, '') ILIKE ${phrasePattern} ESCAPE '!' THEN 0.80 ELSE 0.0 END,
              CASE WHEN COALESCE(chunk.fragmento_texto, '') ILIKE ${phrasePattern} ESCAPE '!' THEN 0.84 ELSE 0.0 END,
              CASE WHEN COALESCE(d.tipo, '') ILIKE ${phrasePattern} ESCAPE '!' OR d.ruta_completa ILIKE ${phrasePattern} ESCAPE '!' THEN 0.72 ELSE 0.0 END,
              LEAST(
                0.88,
                (
                  ts_rank_cd(
                    to_tsvector(
                      'spanish',
                      COALESCE(d.nombre, '') || ' ' ||
                      COALESCE(d.codigo_documental, '') || ' ' ||
                      COALESCE(d.descripcion, '') || ' ' ||
                      COALESCE(d.tipo, '') || ' ' ||
                      COALESCE(chunk.fragmento_texto, '')
                    ),
                    plainto_tsquery('spanish', ${cleanQuery})
                  )::double precision * 0.45
                ) + (${tokenCoverageSql} * 0.65)
              )
            )
          )::double precision AS "scoreLexico"
        FROM documentos d
        INNER JOIN carpetas c ON d.carpeta_id = c.id
        LEFT JOIN LATERAL (
          SELECT
            dv.fragmento_texto,
            dv.numero_chunk
          FROM documento_vector dv
          WHERE dv.documento_id = d.id
            AND (
              dv.fragmento_texto ILIKE ${phrasePattern} ESCAPE '!'
              OR to_tsvector('spanish', dv.fragmento_texto) @@ plainto_tsquery('spanish', ${cleanQuery})
              OR (${chunkTokenMatchSql})
            )
          ORDER BY
            CASE WHEN dv.fragmento_texto ILIKE ${phrasePattern} ESCAPE '!' THEN 1 ELSE 0 END DESC,
            ts_rank_cd(
              to_tsvector('spanish', dv.fragmento_texto),
              plainto_tsquery('spanish', ${cleanQuery})
            ) DESC,
            dv.numero_chunk ASC
          LIMIT 1
        ) chunk ON TRUE
        WHERE ${whereFilters}
          AND (
            d.nombre ILIKE ${phrasePattern} ESCAPE '!'
            OR COALESCE(d.codigo_documental, '') ILIKE ${phrasePattern} ESCAPE '!'
            OR COALESCE(d.descripcion, '') ILIKE ${phrasePattern} ESCAPE '!'
            OR COALESCE(d.tipo, '') ILIKE ${phrasePattern} ESCAPE '!'
            OR d.ruta_completa ILIKE ${phrasePattern} ESCAPE '!'
            OR COALESCE(chunk.fragmento_texto, '') ILIKE ${phrasePattern} ESCAPE '!'
            OR to_tsvector(
              'spanish',
              COALESCE(d.nombre, '') || ' ' ||
              COALESCE(d.codigo_documental, '') || ' ' ||
              COALESCE(d.descripcion, '') || ' ' ||
              COALESCE(d.tipo, '') || ' ' ||
              COALESCE(chunk.fragmento_texto, '')
            ) @@ plainto_tsquery('spanish', ${cleanQuery})
            OR (${tokenMatchSql})
          )
      )
    `;

    const [items, countRows] = await Promise.all([
      this.prisma.$queryRaw<RawDocumentSearchRow[]>(Prisma.sql`
        ${baseCte}
        SELECT
          *,
          "scoreLexico" AS "scoreSimilitud"
        FROM matched_docs
        ORDER BY "scoreLexico" DESC, nombre ASC, id ASC
        LIMIT ${limit}::int OFFSET ${offset}::int;
      `),
      this.prisma.$queryRaw<CountRow[]>(Prisma.sql`
        ${baseCte}
        SELECT COUNT(*)::int AS total
        FROM matched_docs;
      `),
    ]);

    return {
      items,
      total: Number(countRows[0]?.total ?? 0),
    };
  }

  /**
   * Búsqueda híbrida: combina similitud semántica vectorial (pgvector) con búsqueda léxica/FTS
   * en PostgreSQL. Agrupa por documento, selecciona el mejor fragmento real sin duplicados,
   * aplica `similarityThreshold` sobre coincidencias semánticas y también recupera documentos
   * sin vectores si tienen coincidencia léxica verificada.
   */
  public async searchHybridDocuments(
    queryVector: number[],
    queryText: string,
    filters: SearchFilterCriteria,
    similarityThreshold: number,
    limit: number,
    offset: number
  ): Promise<RepositorySearchPage> {
    const vectorString = this.formatVectorLiteral(queryVector);
    const whereFilters = this.buildDocumentFilterSql(filters);
    const cleanQuery = queryText.trim();
    const tokens = extractSearchTokens(cleanQuery);
    const phrasePattern = `%${escapeLikePattern(cleanQuery)}%`;
    const tokenMatchSql = this.buildTokenMatchCondition(tokens, true);
    const tokenCoverageSql = this.buildTokenCoverageRatioSql(tokens, true);
    const chunkTokenMatchSql = this.buildChunkTokenMatchCondition(tokens);

    const baseCte = Prisma.sql`
      WITH best_semantic_chunk AS (
        SELECT
          dv.documento_id,
          dv.fragmento_texto,
          dv.numero_chunk,
          GREATEST(0.0, LEAST(1.0, (1 - (dv.embedding <=> ${vectorString}::vector))))::double precision AS score_semantico,
          ROW_NUMBER() OVER (
            PARTITION BY dv.documento_id
            ORDER BY (dv.embedding <=> ${vectorString}::vector) ASC, dv.numero_chunk ASC
          ) AS rn
        FROM documento_vector dv
        INNER JOIN documentos d ON dv.documento_id = d.id
        INNER JOIN carpetas c ON d.carpeta_id = c.id
        WHERE ${whereFilters}
      ),
      doc_candidates AS (
        SELECT
          d.id,
          d.carpeta_id AS "carpetaId",
          d.codigo_documental AS "codigo",
          d.dropbox_file_id AS "dropboxFileId",
          d.nombre,
          d.descripcion,
          d.formato,
          d.tipo,
          d.anio,
          d.ruta_completa AS "rutaCompleta",
          c.nombre AS "carpetaMadre",
          d.created_at AS "createdAt",
          d.updated_at AS "updatedAt",
          CASE
            WHEN sem.score_semantico IS NOT NULL AND sem.score_semantico >= ${similarityThreshold}::double precision
              THEN sem.fragmento_texto
            WHEN lex_chunk.fragmento_texto IS NOT NULL
              THEN lex_chunk.fragmento_texto
            ELSE NULL::text
          END AS "fragmentoTexto",
          CASE
            WHEN sem.score_semantico IS NOT NULL AND sem.score_semantico >= ${similarityThreshold}::double precision
              THEN sem.numero_chunk
            WHEN lex_chunk.numero_chunk IS NOT NULL
              THEN lex_chunk.numero_chunk
            ELSE NULL::int
          END AS "numeroChunk",
          sem.score_semantico AS "scoreSemantico",
          CASE
            WHEN (
              d.nombre ILIKE ${phrasePattern} ESCAPE '!'
              OR COALESCE(d.codigo_documental, '') ILIKE ${phrasePattern} ESCAPE '!'
              OR COALESCE(d.descripcion, '') ILIKE ${phrasePattern} ESCAPE '!'
              OR COALESCE(d.tipo, '') ILIKE ${phrasePattern} ESCAPE '!'
              OR d.ruta_completa ILIKE ${phrasePattern} ESCAPE '!'
              OR COALESCE(chunk.fragmento_texto, '') ILIKE ${phrasePattern} ESCAPE '!'
              OR to_tsvector(
                'spanish',
                COALESCE(d.nombre, '') || ' ' ||
                COALESCE(d.codigo_documental, '') || ' ' ||
                COALESCE(d.descripcion, '') || ' ' ||
                COALESCE(d.tipo, '') || ' ' ||
                COALESCE(chunk.fragmento_texto, '')
              ) @@ plainto_tsquery('spanish', ${cleanQuery})
              OR (${tokenMatchSql})
            ) THEN LEAST(
              1.0,
              GREATEST(
                CASE WHEN LOWER(TRIM(COALESCE(d.codigo_documental, ''))) = LOWER(${cleanQuery}) THEN 1.0 ELSE 0.0 END,
                CASE WHEN COALESCE(d.codigo_documental, '') ILIKE ${phrasePattern} ESCAPE '!' THEN 0.94 ELSE 0.0 END,
                CASE WHEN d.nombre ILIKE ${phrasePattern} ESCAPE '!' THEN 0.90 ELSE 0.0 END,
                CASE WHEN COALESCE(d.descripcion, '') ILIKE ${phrasePattern} ESCAPE '!' THEN 0.80 ELSE 0.0 END,
                CASE WHEN COALESCE(chunk.fragmento_texto, '') ILIKE ${phrasePattern} ESCAPE '!' THEN 0.84 ELSE 0.0 END,
                CASE WHEN COALESCE(d.tipo, '') ILIKE ${phrasePattern} ESCAPE '!' OR d.ruta_completa ILIKE ${phrasePattern} ESCAPE '!' THEN 0.72 ELSE 0.0 END,
                LEAST(
                  0.88,
                  (
                    ts_rank_cd(
                      to_tsvector(
                        'spanish',
                        COALESCE(d.nombre, '') || ' ' ||
                        COALESCE(d.codigo_documental, '') || ' ' ||
                        COALESCE(d.descripcion, '') || ' ' ||
                        COALESCE(d.tipo, '') || ' ' ||
                        COALESCE(chunk.fragmento_texto, '')
                      ),
                      plainto_tsquery('spanish', ${cleanQuery})
                    )::double precision * 0.45
                  ) + (${tokenCoverageSql} * 0.65)
                )
              )
            )::double precision
            ELSE 0.0::double precision
          END AS "scoreLexico"
        FROM documentos d
        INNER JOIN carpetas c ON d.carpeta_id = c.id
        LEFT JOIN best_semantic_chunk sem ON sem.documento_id = d.id AND sem.rn = 1
        LEFT JOIN LATERAL (
          SELECT
            dv.fragmento_texto,
            dv.numero_chunk
          FROM documento_vector dv
          WHERE dv.documento_id = d.id
            AND (
              dv.fragmento_texto ILIKE ${phrasePattern} ESCAPE '!'
              OR to_tsvector('spanish', dv.fragmento_texto) @@ plainto_tsquery('spanish', ${cleanQuery})
              OR (${chunkTokenMatchSql})
            )
          ORDER BY
            CASE WHEN dv.fragmento_texto ILIKE ${phrasePattern} ESCAPE '!' THEN 1 ELSE 0 END DESC,
            ts_rank_cd(
              to_tsvector('spanish', dv.fragmento_texto),
              plainto_tsquery('spanish', ${cleanQuery})
            ) DESC,
            dv.numero_chunk ASC
          LIMIT 1
        ) lex_chunk ON TRUE
        LEFT JOIN LATERAL (
          SELECT lex_chunk.fragmento_texto AS fragmento_texto
        ) chunk ON TRUE
        WHERE ${whereFilters}
      ),
      scored_docs AS (
        SELECT
          id,
          "carpetaId",
          "codigo",
          "dropboxFileId",
          nombre,
          descripcion,
          formato,
          tipo,
          anio,
          "rutaCompleta",
          "carpetaMadre",
          "createdAt",
          "updatedAt",
          "fragmentoTexto",
          "numeroChunk",
          "scoreSemantico",
          CASE WHEN "scoreLexico" > 0 THEN "scoreLexico" ELSE NULL::double precision END AS "scoreLexico",
          CASE
            WHEN "scoreSemantico" IS NOT NULL AND "scoreSemantico" >= ${similarityThreshold}::double precision AND "scoreLexico" > 0
              THEN LEAST(1.0, GREATEST("scoreSemantico" + (0.10 * "scoreLexico"), "scoreLexico" + 0.05))::double precision
            WHEN "scoreSemantico" IS NOT NULL AND "scoreSemantico" >= ${similarityThreshold}::double precision
              THEN "scoreSemantico"
            ELSE "scoreLexico"
          END AS "scoreSimilitud"
        FROM doc_candidates
        WHERE (
          ("scoreSemantico" IS NOT NULL AND "scoreSemantico" >= ${similarityThreshold}::double precision)
          OR "scoreLexico" > 0
        )
      )
    `;

    const [items, countRows] = await Promise.all([
      this.prisma.$queryRaw<RawDocumentSearchRow[]>(Prisma.sql`
        ${baseCte}
        SELECT *
        FROM scored_docs
        ORDER BY "scoreSimilitud" DESC, nombre ASC, id ASC
        LIMIT ${limit}::int OFFSET ${offset}::int;
      `),
      this.prisma.$queryRaw<CountRow[]>(Prisma.sql`
        ${baseCte}
        SELECT COUNT(*)::int AS total
        FROM scored_docs;
      `),
    ]);

    return {
      items,
      total: Number(countRows[0]?.total ?? 0),
    };
  }

  /**
   * Método heredado de compatibilidad: delega a `searchSemanticDocuments` deduplicado.
   */
  public async searchSimilarDocuments(
    queryVector: number[],
    params: SearchQueryDTO,
    similarityThreshold = env.SIMILARITY_THRESHOLD
  ): Promise<RawDocumentVectorRow[]> {
    const offset =
      params.offset !== undefined ? params.offset : ((params.page ?? 1) - 1) * params.limit;
    const { items } = await this.searchSemanticDocuments(
      queryVector,
      {
        carpetaId: params.carpetaId,
        includeSubfolders: params.includeSubfolders,
        tipo: params.tipo,
        formato: params.formato,
        anio: params.anio,
      },
      similarityThreshold,
      params.limit,
      offset,
      params.q
    );
    return items;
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
