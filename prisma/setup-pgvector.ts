import { PrismaClient } from '@prisma/client';

try {
  process.loadEnvFile();
} catch {
  // Permite continuar si las variables de entorno ya están inyectadas en el sistema
}

const prisma = new PrismaClient();

interface ExtensionRow {
  extname: string;
  extversion: string;
}

interface IndexRow {
  indexname: string;
  indexdef: string;
}

async function main(): Promise<void> {
  console.log('Iniciando configuración idempotente de pgvector e índice HNSW...');

  // 1. Asegurar extensiones PostgreSQL requeridas por el modelo ER
  await prisma.$executeRaw`CREATE EXTENSION IF NOT EXISTS vector;`;
  await prisma.$executeRaw`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`;

  // 2. Asegurar índice HNSW para búsqueda por similitud coseno (PDG-21)
  await prisma.$executeRaw`
    CREATE INDEX IF NOT EXISTS idx_documento_vector_embedding_hnsw
    ON documento_vector
    USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);
  `;

  // 3. Asegurar índice B-Tree en documento_id para joins y reemplazo eficiente de vectores
  await prisma.$executeRaw`
    CREATE INDEX IF NOT EXISTS idx_documento_vector_documento_id
    ON documento_vector (documento_id);
  `;

  // 4. Verificación en catálogos de sistema de PostgreSQL
  const extensions = await prisma.$queryRaw<ExtensionRow[]>`
    SELECT extname, extversion
    FROM pg_extension
    WHERE extname IN ('vector', 'uuid-ossp')
    ORDER BY extname ASC;
  `;

  const indexes = await prisma.$queryRaw<IndexRow[]>`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = ANY(current_schemas(false))
      AND tablename = 'documento_vector'
    ORDER BY indexname ASC;
  `;

  const vectorExt = extensions.find((ext) => ext.extname === 'vector');
  const uuidExt = extensions.find((ext) => ext.extname === 'uuid-ossp');
  const hnswIdx = indexes.find((idx) => idx.indexdef.toLowerCase().includes('using hnsw'));
  const docIdIdx = indexes.find((idx) => idx.indexname === 'idx_documento_vector_documento_id');

  if (!vectorExt || !uuidExt) {
    throw new Error('No se pudieron verificar las extensiones requeridas (vector, uuid-ossp).');
  }

  if (!hnswIdx || !docIdIdx) {
    throw new Error('No se pudieron verificar los índices requeridos sobre documento_vector.');
  }

  console.log(`Extensiones activas: vector (${vectorExt.extversion}), uuid-ossp (${uuidExt.extversion})`);
  console.log(`Índice HNSW verificado: ${hnswIdx.indexname}`);
  console.log(`Índice FK verificado: ${docIdIdx.indexname}`);
  console.log('Configuración de almacén vectorial pgvector completada correctamente.');
}

main()
  .catch((error: unknown) => {
    console.error('Error configurando pgvector e índice HNSW:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
