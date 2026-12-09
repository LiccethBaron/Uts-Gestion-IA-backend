import fs from 'node:fs/promises';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { env } from '../src/config/env.js';
import { SearchQuerySchema } from '../src/dtos/search.dto.js';
import { VectorRepository } from '../src/repositories/vector.repository.js';
import { AIService } from '../src/services/ai.service.js';
import { SearchService } from '../src/services/search.service.js';

const GoldenCaseSchema = z.object({
  id: z.string().min(1),
  query: z.string().min(2),
  expectedCodes: z.array(z.string().min(1)).min(1),
  filters: z
    .object({
      tipo: z.string().optional(),
      formato: z.enum(['pdf', 'docx', 'xlsx', 'doc', 'xls']).optional(),
      anio: z.number().int().min(1980).max(2100).optional(),
      carpetaId: z.string().uuid().optional(),
    })
    .optional(),
});

const GoldenDatasetSchema = z.object({
  version: z.string().default('1.0.0'),
  description: z.string().optional(),
  targets: z
    .object({
      top5Accuracy: z.number().min(0).max(1).default(0.85),
      mrr: z.number().min(0).max(1).default(0.7),
    })
    .default({ top5Accuracy: 0.85, mrr: 0.7 }),
  cases: z.array(GoldenCaseSchema).min(1),
});

interface CaseEvaluationResult {
  id: string;
  query: string;
  expectedCodes: string[];
  rank: number | null;
  reciprocalRank: number;
  top5Hit: boolean;
  topReturnedCode: string;
  topReturnedScore: number;
  coldLatencyMs: number;
  warmLatencyMs: number;
  skipped: boolean;
}

const normalizeCode = (code: string | null | undefined): string =>
  (code ?? '').trim().toUpperCase();

const parseCliArgs = (): {
  datasetPath: string;
  mode: 'semantico' | 'convencional' | 'hibrido';
  strict: boolean;
} => {
  const args = process.argv.slice(2);
  let datasetPath = path.resolve(process.cwd(), 'scripts/golden-dataset.json');
  let mode: 'semantico' | 'convencional' | 'hibrido' = 'semantico';
  let strict = false;

  for (const arg of args) {
    if (arg === '--strict') {
      strict = true;
    } else if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length).trim().toLowerCase();
      if (value === 'semantico' || value === 'convencional' || value === 'hibrido') {
        mode = value;
      }
    } else if (!arg.startsWith('--')) {
      datasetPath = path.resolve(process.cwd(), arg);
    }
  }

  return { datasetPath, mode, strict };
};

const prisma = new PrismaClient({ log: ['error'] });

async function main(): Promise<void> {
  const { datasetPath, mode, strict } = parseCliArgs();

  const rawJson = await fs.readFile(datasetPath, 'utf-8');
  const dataset = GoldenDatasetSchema.parse(JSON.parse(rawJson) as unknown);

  const vectorRepo = new VectorRepository(prisma);
  const aiService = new AIService();
  const searchService = new SearchService(vectorRepo, aiService);
  const aiConfig = aiService.getConfigSummary();

  // Verificar códigos disponibles en PostgreSQL para omitir casos cuyos documentos aún no existan
  const dbDocs = await prisma.documento.findMany({
    select: {
      codigoDocumental: true,
      _count: {
        select: { documentosVector: true },
      },
    },
  });

  const availableCodes = new Set(
    dbDocs
      .filter((doc) => (mode === 'semantico' ? doc._count.documentosVector > 0 : true))
      .map((doc) => normalizeCode(doc.codigoDocumental))
      .filter((code) => code.length > 0)
  );

  console.log('======================================================================');
  console.log(' Evaluación Motor de Búsqueda UTS (RNF-02 / Regla IA-05)');
  console.log('======================================================================');
  console.log(`Dataset:     ${datasetPath} (v${dataset.version})`);
  console.log(`Modo:        ${mode} | Embeddings: ${aiConfig.apiKeyConfigured ? 'live' : 'mock'} (${aiConfig.model}, ${aiConfig.dimension}d)`);
  console.log(`Umbral:      ${(env.SIMILARITY_THRESHOLD * 100).toFixed(1)}%`);
  console.log(`Metas:       Top-5 Accuracy >= ${(dataset.targets.top5Accuracy * 100).toFixed(0)}% | MRR >= ${dataset.targets.mrr.toFixed(2)}`);
  console.log('----------------------------------------------------------------------');

  const evaluations: CaseEvaluationResult[] = [];

  for (const testCase of dataset.cases) {
    const normalizedExpected = testCase.expectedCodes.map(normalizeCode);
    const hasAtLeastOneAvailable = normalizedExpected.some((code) => availableCodes.has(code));

    if (!hasAtLeastOneAvailable) {
      console.log(
        `[SKIP] ${testCase.id} | "${testCase.query}" | Ningún código esperado (${testCase.expectedCodes.join(', ')}) está indexado todavía.`
      );
      evaluations.push({
        id: testCase.id,
        query: testCase.query,
        expectedCodes: testCase.expectedCodes,
        rank: null,
        reciprocalRank: 0,
        top5Hit: false,
        topReturnedCode: 'N/A',
        topReturnedScore: 0,
        coldLatencyMs: 0,
        warmLatencyMs: 0,
        skipped: true,
      });
      continue;
    }

    const searchParams = SearchQuerySchema.parse({
      q: testCase.query,
      modo: mode,
      tipo: testCase.filters?.tipo,
      formato: testCase.filters?.formato,
      anio: testCase.filters?.anio,
      carpetaId: testCase.filters?.carpetaId,
      limit: 5,
      offset: 0,
    });

    // 1. Ejecución en frío (sin caché para esta consulta)
    const coldStart = performance.now();
    const { data: results } = await searchService.searchDocuments(searchParams);
    const coldLatencyMs = Math.round(performance.now() - coldStart);

    // 2. Ejecución en caliente (midiendo impacto del caché LRU de embeddings)
    const warmStart = performance.now();
    await searchService.searchDocuments(searchParams);
    const warmLatencyMs = Math.round(performance.now() - warmStart);

    const matchedIndex = results.findIndex((item) =>
      normalizedExpected.includes(normalizeCode(item.codigo))
    );
    const rank = matchedIndex >= 0 ? matchedIndex + 1 : null;
    const reciprocalRank = rank !== null ? 1 / rank : 0;
    const top5Hit = rank !== null && rank <= 5;
    const topResult = results[0];

    const statusTag = top5Hit ? 'PASS' : 'MISS';
    console.log(
      `[${statusTag}] ${testCase.id} | rank=${rank ?? 'MISS'} | top=${topResult ? `${topResult.codigo} (${(topResult.scoreSimilitud * 100).toFixed(1)}%)` : 'SIN RESULTADOS'} | frío=${coldLatencyMs}ms | caché=${warmLatencyMs}ms | "${testCase.query}"`
    );

    evaluations.push({
      id: testCase.id,
      query: testCase.query,
      expectedCodes: testCase.expectedCodes,
      rank,
      reciprocalRank,
      top5Hit,
      topReturnedCode: topResult?.codigo ?? 'NONE',
      topReturnedScore: topResult?.scoreSimilitud ?? 0,
      coldLatencyMs,
      warmLatencyMs,
      skipped: false,
    });
  }

  const active = evaluations.filter((item) => !item.skipped);
  if (active.length === 0) {
    console.log('\nNo hay casos activos evaluables: indexa primero los documentos del Golden Dataset.');
    return;
  }

  const top5Hits = active.filter((item) => item.top5Hit).length;
  const top5Accuracy = top5Hits / active.length;
  const mrr = active.reduce((acc, item) => acc + item.reciprocalRank, 0) / active.length;
  const avgColdMs = Math.round(
    active.reduce((acc, item) => acc + item.coldLatencyMs, 0) / active.length
  );
  const avgWarmMs = Math.round(
    active.reduce((acc, item) => acc + item.warmLatencyMs, 0) / active.length
  );
  const cacheStats = aiService.getQueryCacheStats();

  const meetsTop5 = top5Accuracy >= dataset.targets.top5Accuracy;
  const meetsMrr = mrr >= dataset.targets.mrr;
  const overallPass = meetsTop5 && meetsMrr;

  console.log('----------------------------------------------------------------------');
  console.log(`Casos evaluados:     ${active.length} / ${evaluations.length}`);
  console.log(
    `Top-5 Accuracy:      ${(top5Accuracy * 100).toFixed(1)}% (${top5Hits}/${active.length}) ${meetsTop5 ? '[CUMPLE]' : '[BAJO META]'}`
  );
  console.log(
    `MRR:                 ${mrr.toFixed(4)} ${meetsMrr ? '[CUMPLE]' : '[BAJO META]'}`
  );
  console.log(`Latencia promedio:   frío=${avgColdMs}ms | con caché=${avgWarmMs}ms`);
  console.log(`Caché LRU activo:    ${cacheStats.size}/${cacheStats.maxEntries} entradas`);
  console.log(`Resultado global:    ${overallPass ? 'APROBADO (RNF-02)' : 'REQUIERE AJUSTES / REINDEXACIÓN'}`);
  console.log('======================================================================');

  if (strict && !overallPass) {
    process.exitCode = 1;
  }
}

main()
  .catch((error: unknown) => {
    console.error('Error ejecutando evaluación Golden Dataset:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
