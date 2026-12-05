import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';
import { PIISanitizer } from '../utils/piiSanitizer.js';

export type EmbeddingMode = 'live' | 'mock';
export type EmbeddingTaskType = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

export interface AIHealthCheckResult {
  ok: boolean;
  mode: EmbeddingMode;
  model: string;
  dimension: number;
  latencyMs: number;
  error?: string;
}

export interface AIConfigSummary {
  model: string;
  dimension: number;
  apiKeyConfigured: boolean;
  similarityThreshold: number;
}

export interface GenerateEmbeddingOptions {
  maxRetries?: number;
  taskType?: EmbeddingTaskType;
  title?: string;
  useCache?: boolean;
}

export interface QueryCacheStats {
  size: number;
  maxEntries: number;
  ttlMs: number;
}

interface QueryCacheEntry {
  vector: number[];
  expiresAt: number;
}

interface AIServiceOptions {
  apiKey?: string;
  modelName?: string;
  dimension?: number;
  similarityThreshold?: number;
  sleep?: (ms: number) => Promise<void>;
  queryCacheMaxEntries?: number;
  queryCacheTtlMs?: number;
}

interface GeminiErrorDetail {
  '@type'?: string;
  retryDelay?: string;
}

interface GeminiErrorBody {
  message?: string;
  status?: string;
  details?: GeminiErrorDetail[];
}

interface GeminiEmbedContentResponse {
  embedding?: {
    values?: unknown;
  };
  error?: GeminiErrorBody;
}

interface GeminiBatchEmbedContentsResponse {
  embeddings?: Array<{
    values?: unknown;
  }>;
  error?: GeminiErrorBody;
}

const HEALTH_CHECK_SAMPLE_TEXT = 'verificacion de conectividad uts';
const EMBEDDING_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_SINGLE_MAX_RETRIES = 2;
const DEFAULT_BATCH_MAX_RETRIES = 5;
const MAX_CHUNKS_PER_BATCH = 12;
const MAX_ESTIMATED_TOKENS_PER_BATCH = 10000;
const MIN_RETRY_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 65000;
const RETRY_SAFETY_BUFFER_MS = 1500;
const INTER_BATCH_PAUSE_MS = 150;
const DEFAULT_QUERY_CACHE_MAX_ENTRIES = 200;
const DEFAULT_QUERY_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutos
const MAX_EMBEDDING_TITLE_LENGTH = 200;
const MAX_JUSTIFICATION_EXCERPT_LENGTH = 220;

const SPANISH_STOPWORDS = new Set([
  'para',
  'con',
  'sin',
  'sobre',
  'entre',
  'desde',
  'hasta',
  'hacia',
  'como',
  'donde',
  'cuando',
  'cual',
  'cuales',
  'quien',
  'quienes',
  'este',
  'esta',
  'estos',
  'estas',
  'ese',
  'esa',
  'esos',
  'esas',
  'aquel',
  'aquella',
  'del',
  'las',
  'los',
  'una',
  'uno',
  'unos',
  'unas',
  'por',
  'que',
  'sus',
  'mas',
  'pero',
  'todo',
  'toda',
  'todos',
  'todas',
]);

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const estimateTokenCount = (text: string): number => {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words * 1.4));
};

const normalizeAccents = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

const extractQueryKeywords = (query: string): string[] => {
  const tokens = normalizeAccents(query)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !SPANISH_STOPWORDS.has(token));

  return [...new Set(tokens)];
};

const truncateCleanly = (text: string, maxLength: number): string => {
  const singleSpaced = text.replace(/\s+/g, ' ').trim();
  if (singleSpaced.length <= maxLength) {
    return singleSpaced;
  }

  const slice = singleSpaced.slice(0, maxLength);
  const lastSpace = slice.lastIndexOf(' ');
  const boundary = lastSpace >= Math.floor(maxLength * 0.6) ? lastSpace : maxLength;
  return `${slice.slice(0, boundary).trim()}...`;
};

const selectBestFragmentExcerpt = (sanitizedFragment: string, query: string): string => {
  const cleanedFragment = sanitizedFragment.replace(/\s+/g, ' ').trim();
  if (!cleanedFragment) return '';

  const keywords = extractQueryKeywords(query);
  const rawSegments = sanitizedFragment
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((segment) => segment.replace(/\s+/g, ' ').trim())
    .filter((segment) => segment.length >= 15);

  if (rawSegments.length === 0) {
    return truncateCleanly(cleanedFragment, MAX_JUSTIFICATION_EXCERPT_LENGTH);
  }

  if (keywords.length === 0) {
    return truncateCleanly(rawSegments[0], MAX_JUSTIFICATION_EXCERPT_LENGTH);
  }

  let bestSegment = rawSegments[0];
  let bestScore = -1;

  for (let i = 0; i < rawSegments.length; i++) {
    const segment = rawSegments[i];
    const normalizedSegment = normalizeAccents(segment);
    let matchedKeywords = 0;

    for (const keyword of keywords) {
      if (normalizedSegment.includes(keyword)) {
        matchedKeywords++;
      }
    }

    // Preferimos segmentos con más términos coincidentes y longitud natural informativa
    const lengthBonus = segment.length >= 40 && segment.length <= 260 ? 0.25 : 0;
    const score = matchedKeywords + lengthBonus;

    if (score > bestScore) {
      bestScore = score;
      bestSegment = segment;
    }
  }

  return truncateCleanly(bestSegment, MAX_JUSTIFICATION_EXCERPT_LENGTH);
};

const parseDurationSeconds = (raw: string | null | undefined): number | null => {
  if (!raw) return null;
  const trimmed = raw.trim();

  const numericSeconds = Number(trimmed);
  if (Number.isFinite(numericSeconds) && numericSeconds > 0) {
    return numericSeconds;
  }

  const secondsSuffixMatch = /^(\d+(?:\.\d+)?)s$/i.exec(trimmed);
  if (secondsSuffixMatch) {
    const parsed = Number(secondsSuffixMatch[1]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  return null;
};

export class AIService {
  private readonly apiKey: string | undefined;
  private readonly modelName: string;
  private readonly dimension: number;
  private readonly similarityThreshold: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly queryCacheMaxEntries: number;
  private readonly queryCacheTtlMs: number;
  private readonly queryCache: Map<string, QueryCacheEntry>;

  constructor(options?: AIServiceOptions) {
    const rawKey = options && 'apiKey' in options ? options.apiKey : env.GEMINI_API_KEY;
    const trimmedKey = rawKey?.trim();
    this.apiKey = trimmedKey && trimmedKey.length > 0 ? trimmedKey : undefined;
    this.modelName = (options?.modelName ?? env.EMBEDDING_MODEL).trim().replace(/^models\//, '');
    this.dimension = options?.dimension ?? env.EMBEDDING_DIMENSION;
    this.similarityThreshold = options?.similarityThreshold ?? env.SIMILARITY_THRESHOLD;
    this.sleep = options?.sleep ?? defaultSleep;
    this.queryCacheMaxEntries = Math.max(
      0,
      options?.queryCacheMaxEntries ?? DEFAULT_QUERY_CACHE_MAX_ENTRIES
    );
    this.queryCacheTtlMs = Math.max(0, options?.queryCacheTtlMs ?? DEFAULT_QUERY_CACHE_TTL_MS);
    this.queryCache = new Map<string, QueryCacheEntry>();
  }

  /**
   * Retorna metadatos seguros de configuración IA sin exponer credenciales.
   */
  public getConfigSummary(): AIConfigSummary {
    return {
      model: this.modelName,
      dimension: this.dimension,
      apiKeyConfigured: Boolean(this.apiKey),
      similarityThreshold: this.similarityThreshold,
    };
  }

  /**
   * Retorna estadísticas actuales del caché LRU de embeddings de consultas.
   */
  public getQueryCacheStats(): QueryCacheStats {
    return {
      size: this.queryCache.size,
      maxEntries: this.queryCacheMaxEntries,
      ttlMs: this.queryCacheTtlMs,
    };
  }

  /**
   * Limpia manualmente el caché LRU en memoria de embeddings de consultas.
   */
  public clearQueryCache(): void {
    this.queryCache.clear();
  }

  /**
   * Genera el vector de embedding numérico para una consulta o fragmento de texto.
   * Aplica sanitización de PII previa (Regla IA-03), soporte de `taskType` asimétrico,
   * caché LRU con TTL para consultas repetidas y reintento automático ante 429 por minuto.
   */
  public async generateEmbedding(
    text: string,
    options?: GenerateEmbeddingOptions
  ): Promise<number[]> {
    const sanitizedText = PIISanitizer.sanitize(text).trim();

    if (!sanitizedText) {
      throw new AppError('El texto para generar embeddings no puede estar vacío', 400);
    }

    const taskType = options?.taskType;
    const shouldUseCache =
      taskType === 'RETRIEVAL_QUERY' &&
      options?.useCache !== false &&
      this.queryCacheMaxEntries > 0 &&
      this.queryCacheTtlMs > 0;

    const cacheKey = shouldUseCache
      ? this.buildQueryCacheKey(sanitizedText, 'RETRIEVAL_QUERY')
      : null;

    if (cacheKey) {
      const cachedVector = this.getCachedQueryVector(cacheKey);
      if (cachedVector) {
        return cachedVector;
      }
    }

    // Fallback controlado únicamente cuando GEMINI_API_KEY no está configurada (modo mock)
    if (!this.apiKey) {
      const mockVector = this.generateMockEmbedding(sanitizedText, this.dimension);
      if (cacheKey) {
        this.setCachedQueryVector(cacheKey, mockVector);
      }
      return mockVector;
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.modelName)}:embedContent`;
    const maxRetries = options?.maxRetries ?? DEFAULT_SINGLE_MAX_RETRIES;

    const payload = await this.postGeminiWithRetry<GeminiEmbedContentResponse>(
      endpoint,
      this.buildEmbedRequestItem(sanitizedText, options),
      maxRetries
    );

    const normalizedVector = this.validateAndNormalizeVector(payload?.embedding?.values);

    if (cacheKey) {
      this.setCachedQueryVector(cacheKey, normalizedVector);
    }

    return normalizedVector;
  }

  /**
   * Genera embeddings en lote usando `:batchEmbedContents`, respetando sanitización PII (Regla IA-03),
   * `taskType` / `title` para indexación documental, micro-lotes amigables con Free Tier (TPM/RPM)
   * y reintento automático ante HTTP 429.
   */
  public async generateEmbeddingsBatch(
    texts: string[],
    options?: GenerateEmbeddingOptions
  ): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    const sanitizedTexts = texts.map((text) => {
      const clean = PIISanitizer.sanitize(text).trim();
      if (!clean) {
        throw new AppError('Uno de los fragmentos para generar embeddings está vacío', 400);
      }
      return clean;
    });

    if (!this.apiKey) {
      return sanitizedTexts.map((cleanText) =>
        this.generateMockEmbedding(cleanText, this.dimension)
      );
    }

    if (sanitizedTexts.length === 1) {
      return [await this.generateEmbedding(sanitizedTexts[0], { ...options, useCache: false })];
    }

    const batches = this.partitionIntoTokenBatches(sanitizedTexts);
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.modelName)}:batchEmbedContents`;
    const maxRetries = options?.maxRetries ?? DEFAULT_BATCH_MAX_RETRIES;
    const allVectors: number[][] = [];

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      const batch = batches[batchIndex];

      const payload = await this.postGeminiWithRetry<GeminiBatchEmbedContentsResponse>(
        endpoint,
        {
          requests: batch.map((sanitizedText) =>
            this.buildEmbedRequestItem(sanitizedText, options)
          ),
        },
        maxRetries
      );

      if (!Array.isArray(payload?.embeddings) || payload.embeddings.length !== batch.length) {
        throw new AppError(
          `Respuesta inválida de la API batchEmbedContents: se esperaban ${batch.length} embeddings y se recibieron ${Array.isArray(payload?.embeddings) ? payload.embeddings.length : 0}`,
          502
        );
      }

      for (const item of payload.embeddings) {
        allVectors.push(this.validateAndNormalizeVector(item?.values));
      }

      if (batchIndex < batches.length - 1) {
        await this.sleep(INTER_BATCH_PAUSE_MS);
      }
    }

    return allVectors;
  }

  /**
   * Verifica la conectividad real del servicio de embeddings (modo live) o el generador local (modo mock),
   * midiendo latencia y validando dimensión sin exponer GEMINI_API_KEY ni usar caché.
   */
  public async checkHealth(): Promise<AIHealthCheckResult> {
    const startedAt = performance.now();

    if (!this.apiKey) {
      const mockVector = this.generateMockEmbedding(HEALTH_CHECK_SAMPLE_TEXT, this.dimension);
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      return {
        ok: mockVector.length === this.dimension,
        mode: 'mock',
        model: this.modelName,
        dimension: mockVector.length,
        latencyMs,
      };
    }

    try {
      // Sin caché ni esperas largas en el endpoint de diagnóstico para medir conectividad real
      const vector = await this.generateEmbedding(HEALTH_CHECK_SAMPLE_TEXT, {
        maxRetries: 0,
        useCache: false,
      });
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      return {
        ok: true,
        mode: 'live',
        model: this.modelName,
        dimension: vector.length,
        latencyMs,
      };
    } catch (error: unknown) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const rawMessage = error instanceof Error ? error.message : 'Fallo desconocido al validar IA';
      return {
        ok: false,
        mode: 'live',
        model: this.modelName,
        dimension: this.dimension,
        latencyMs,
        error: this.sanitizeErrorMessage(rawMessage),
      };
    }
  }

  /**
   * Construye una justificación explicativa extractiva basada estrictamente en el `fragmentoTexto`
   * ganador recuperado de `documento_vector` y metadatos oficiales verificados (RF-05, Regla IA-02).
   * Cero alucinación, 0 ms de latencia externa y 0 consumo adicional de cuota API.
   */
  public async buildJustification(
    query: string,
    documentTitle: string,
    documentDescription?: string | null,
    matchedFragment?: string | null
  ): Promise<string> {
    const sanitizedQuery = PIISanitizer.sanitize(query).trim();
    const sanitizedTitle = PIISanitizer.sanitize(documentTitle).trim();
    const cleanDesc = documentDescription ? PIISanitizer.sanitize(documentDescription).trim() : '';
    const cleanFragment = matchedFragment ? PIISanitizer.sanitize(matchedFragment).trim() : '';

    if (cleanFragment.length >= 20) {
      const excerpt = selectBestFragmentExcerpt(cleanFragment, sanitizedQuery);
      if (excerpt.length >= 15) {
        return `Coincidencia verificada en "${sanitizedTitle}" para "${sanitizedQuery}": «${excerpt}»`;
      }
    }

    if (cleanDesc.length > 0) {
      const summaryDesc = truncateCleanly(cleanDesc, MAX_JUSTIFICATION_EXCERPT_LENGTH);
      return `Coincidencia en los metadatos oficiales de "${sanitizedTitle}" para "${sanitizedQuery}": ${summaryDesc}`;
    }

    return `El documento "${sanitizedTitle}" coincide con los criterios oficiales de la consulta "${sanitizedQuery}".`;
  }

  /**
   * Construye el objeto de solicitud compatible con `:embedContent` y `:batchEmbedContents`.
   */
  private buildEmbedRequestItem(
    sanitizedText: string,
    options?: GenerateEmbeddingOptions
  ): Record<string, unknown> {
    const item: Record<string, unknown> = {
      model: `models/${this.modelName}`,
      content: { parts: [{ text: sanitizedText }] },
      outputDimensionality: this.dimension,
    };

    if (options?.taskType) {
      item.taskType = options.taskType;
    }

    // La API de Gemini únicamente admite `title` cuando `taskType` es `RETRIEVAL_DOCUMENT`
    if (options?.taskType === 'RETRIEVAL_DOCUMENT' && options.title) {
      const sanitizedTitle = PIISanitizer.sanitize(options.title)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_EMBEDDING_TITLE_LENGTH);
      if (sanitizedTitle.length > 0) {
        item.title = sanitizedTitle;
      }
    }

    return item;
  }

  /**
   * Construye clave de caché libre de PII a partir del texto ya sanitizado.
   */
  private buildQueryCacheKey(sanitizedText: string, taskType: EmbeddingTaskType): string {
    const normalized = sanitizedText.replace(/\s+/g, ' ').trim().toLowerCase();
    return `${this.modelName}|${this.dimension}|${taskType}|${normalized}`;
  }

  private getCachedQueryVector(cacheKey: string): number[] | null {
    const entry = this.queryCache.get(cacheKey);
    if (!entry) {
      return null;
    }

    if (Date.now() >= entry.expiresAt) {
      this.queryCache.delete(cacheKey);
      return null;
    }

    // Actualizar orden LRU (mover al final del Map)
    this.queryCache.delete(cacheKey);
    this.queryCache.set(cacheKey, entry);
    return [...entry.vector];
  }

  private setCachedQueryVector(cacheKey: string, vector: number[]): void {
    if (this.queryCache.has(cacheKey)) {
      this.queryCache.delete(cacheKey);
    } else if (this.queryCache.size >= this.queryCacheMaxEntries) {
      const oldestKey = this.queryCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.queryCache.delete(oldestKey);
      }
    }

    this.queryCache.set(cacheKey, {
      vector: [...vector],
      expiresAt: Date.now() + this.queryCacheTtlMs,
    });
  }

  /**
   * Agrupa fragmentos en micro-lotes acotados por cantidad y presupuesto estimado de tokens.
   */
  private partitionIntoTokenBatches(texts: string[]): string[][] {
    const batches: string[][] = [];
    let currentBatch: string[] = [];
    let currentTokens = 0;

    for (const text of texts) {
      const estimatedTokens = estimateTokenCount(text);
      const wouldExceedCount = currentBatch.length >= MAX_CHUNKS_PER_BATCH;
      const wouldExceedTokens =
        currentBatch.length > 0 &&
        currentTokens + estimatedTokens > MAX_ESTIMATED_TOKENS_PER_BATCH;

      if (wouldExceedCount || wouldExceedTokens) {
        batches.push(currentBatch);
        currentBatch = [];
        currentTokens = 0;
      }

      currentBatch.push(text);
      currentTokens += estimatedTokens;
    }

    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    return batches;
  }

  /**
   * Ejecuta una petición POST a Gemini con manejo automático de HTTP 429 (rate limit por minuto).
   */
  private async postGeminiWithRetry<TResponse extends { error?: GeminiErrorBody }>(
    endpoint: string,
    body: Record<string, unknown>,
    maxRetries: number
  ): Promise<TResponse> {
    const apiKey = this.apiKey;
    if (!apiKey) {
      throw new AppError('GEMINI_API_KEY no está configurada', 500);
    }

    const totalAttempts = Math.max(1, maxRetries + 1);

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(EMBEDDING_REQUEST_TIMEOUT_MS),
        });
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : 'Error de red desconocido';
        throw new AppError(
          this.sanitizeErrorMessage(`No se pudo conectar con la API de embeddings de Gemini: ${detail}`),
          502
        );
      }

      let payload: TResponse | null = null;
      try {
        payload = (await response.json()) as TResponse;
      } catch {
        payload = null;
      }

      if (response.ok && payload) {
        return payload;
      }

      const apiReason = payload?.error?.message || response.statusText || 'Error desconocido';

      if (response.status === 429) {
        const retryDelayMs = this.extractRetryDelayMs(response, payload?.error, apiReason);
        const isZeroOrDailyLimit =
          /\blimit:\s*0\b/i.test(apiReason) ||
          (/per\s+day|daily|per_day/i.test(apiReason) && retryDelayMs === null);

        if (!isZeroOrDailyLimit && attempt < totalAttempts) {
          const waitMs =
            retryDelayMs ?? Math.min(MAX_RETRY_DELAY_MS, MIN_RETRY_DELAY_MS * Math.pow(2, attempt));
          const waitSeconds = Math.ceil(waitMs / 1000);
          console.warn(
            `[AI][RATE_LIMIT] Cuota por minuto de Gemini alcanzada (HTTP 429). Esperando ${waitSeconds}s antes del reintento ${attempt}/${maxRetries}...`
          );
          await this.sleep(waitMs);
          continue;
        }

        const retryHint =
          retryDelayMs !== null
            ? ` Intenta nuevamente en ${Math.ceil(retryDelayMs / 1000)} segundos.`
            : '';

        throw new AppError(
          this.sanitizeErrorMessage(
            `Límite de cuota de Gemini alcanzado (HTTP 429).${retryHint} Detalle: ${apiReason}`
          ),
          429
        );
      }

      throw new AppError(
        this.sanitizeErrorMessage(
          `Error en API de embeddings Gemini (HTTP ${response.status}): ${apiReason}`
        ),
        502
      );
    }

    throw new AppError('No se pudo obtener respuesta de la API de embeddings de Gemini', 502);
  }

  /**
   * Extrae el tiempo de espera sugerido por Gemini desde Retry-After, RetryInfo o el texto del error.
   */
  private extractRetryDelayMs(
    response: Response,
    errorBody: GeminiErrorBody | undefined,
    apiReason: string
  ): number | null {
    const headerSeconds = parseDurationSeconds(response.headers.get('retry-after'));
    if (headerSeconds !== null) {
      return Math.min(
        MAX_RETRY_DELAY_MS,
        Math.max(MIN_RETRY_DELAY_MS, Math.ceil(headerSeconds * 1000) + RETRY_SAFETY_BUFFER_MS)
      );
    }

    if (Array.isArray(errorBody?.details)) {
      for (const detail of errorBody.details) {
        const detailSeconds = parseDurationSeconds(detail.retryDelay);
        if (detailSeconds !== null) {
          return Math.min(
            MAX_RETRY_DELAY_MS,
            Math.max(MIN_RETRY_DELAY_MS, Math.ceil(detailSeconds * 1000) + RETRY_SAFETY_BUFFER_MS)
          );
        }
      }
    }

    const messageMatch = /retry\s+in\s+(\d+(?:\.\d+)?)s/i.exec(apiReason);
    if (messageMatch) {
      const parsedSeconds = Number(messageMatch[1]);
      if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
        return Math.min(
          MAX_RETRY_DELAY_MS,
          Math.max(MIN_RETRY_DELAY_MS, Math.ceil(parsedSeconds * 1000) + RETRY_SAFETY_BUFFER_MS)
        );
      }
    }

    return null;
  }

  /**
   * Valida que el vector devuelto tenga exactamente `this.dimension` números finitos y aplica normalización L2
   * (necesaria cuando `gemini-embedding-001` retorna vectores truncados vía `outputDimensionality`).
   */
  private validateAndNormalizeVector(values: unknown): number[] {
    if (!Array.isArray(values)) {
      throw new AppError(
        'Respuesta inválida de la API de embeddings: no se recibió un vector numérico',
        502
      );
    }

    if (values.length !== this.dimension) {
      throw new AppError(
        `Dimensión inesperada de embedding: se esperaban ${this.dimension} valores y se recibieron ${values.length}`,
        502
      );
    }

    let squaredNorm = 0;
    const validated: number[] = new Array<number>(this.dimension);

    for (let i = 0; i < this.dimension; i++) {
      const value = values[i];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new AppError(
          `Respuesta inválida de la API de embeddings: valor no finito en la posición ${i}`,
          502
        );
      }
      validated[i] = value;
      squaredNorm += value * value;
    }

    const norm = Math.sqrt(squaredNorm);
    if (!Number.isFinite(norm) || norm === 0) {
      throw new AppError('Respuesta inválida de la API de embeddings: vector de norma cero', 502);
    }

    return validated.map((value) => value / norm);
  }

  /**
   * Elimina cualquier rastro accidental de la API key en mensajes de error o diagnóstico.
   */
  private sanitizeErrorMessage(message: string): string {
    if (!this.apiKey) {
      return message;
    }
    return message.split(this.apiKey).join('[REDACTED]');
  }

  /**
   * Generador determinista de vector mock para pruebas y entornos locales sin llave de API.
   */
  private generateMockEmbedding(seedText: string, dim: number): number[] {
    const vector = new Array<number>(dim).fill(0);
    let hash = 0;
    for (let i = 0; i < seedText.length; i++) {
      hash = (hash << 5) - hash + seedText.charCodeAt(i);
      hash |= 0;
    }

    let norm = 0;
    for (let i = 0; i < dim; i++) {
      const val = Math.sin(hash + i);
      vector[i] = val;
      norm += val * val;
    }

    norm = Math.sqrt(norm) || 1;
    return vector.map((v) => parseFloat((v / norm).toFixed(6)));
  }
}
