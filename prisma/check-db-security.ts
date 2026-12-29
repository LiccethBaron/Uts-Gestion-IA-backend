import { PrismaClient } from '@prisma/client';

try {
  process.loadEnvFile();
} catch {
  // Permite continuar cuando las variables de entorno ya están inyectadas
}

const prisma = new PrismaClient();

const REQUIRED_TABLES = [
  'carpetas',
  'detalles_sincronizacion_cron_j',
  'documento_lectura',
  'documento_vector',
  'documentos',
  'logs_sincronizacion_cron_j',
  'logs_user',
  'roles',
  'usuarios',
] as const;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const STRICT_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);

interface RlsRow {
  tablename: string;
  rowsecurity: boolean;
}

interface GrantRow {
  grantee: string;
  table_name: string;
  privilege_type: string;
}

interface TriggerRow {
  tgname: string;
}

interface RoleRow {
  current_user: string;
  usesuper: boolean;
  rolbypassrls: boolean;
}

async function main(): Promise<void> {
  const dbUrlRaw = process.env.DATABASE_URL ?? '';
  let tlsStatus = 'DESCONOCIDO';

  try {
    const parsedUrl = new URL(dbUrlRaw);
    const sslMode = parsedUrl.searchParams.get('sslmode')?.toLowerCase() ?? '';
    if (LOCAL_HOSTS.has(parsedUrl.hostname)) {
      tlsStatus = `LOCAL (${parsedUrl.hostname})`;
    } else if (STRICT_SSL_MODES.has(sslMode)) {
      tlsStatus = `OK (sslmode=${sslMode})`;
    } else {
      tlsStatus = `ADVERTENCIA: falta sslmode=require en DATABASE_URL (host=${parsedUrl.hostname})`;
    }
  } catch {
    tlsStatus = 'ADVERTENCIA: no se pudo analizar DATABASE_URL';
  }

  const [roleRows, rlsRows, grantRows, triggerRows] = await Promise.all([
    prisma.$queryRaw<RoleRow[]>`
      SELECT current_user, r.rolsuper AS usesuper, r.rolbypassrls
      FROM pg_roles r
      WHERE r.rolname = current_user;
    `,
    prisma.$queryRaw<RlsRow[]>`
      SELECT tablename, rowsecurity
      FROM pg_tables
      WHERE schemaname = 'public'
      ORDER BY tablename ASC;
    `,
    prisma.$queryRaw<GrantRow[]>`
      SELECT grantee, table_name, privilege_type
      FROM information_schema.role_table_grants
      WHERE table_schema = 'public'
        AND grantee IN ('PUBLIC', 'anon', 'authenticated')
      ORDER BY table_name, grantee, privilege_type;
    `,
    prisma.$queryRaw<TriggerRow[]>`
      SELECT tgname
      FROM pg_trigger
      WHERE NOT tgisinternal
        AND tgrelid = 'public.logs_user'::regclass
        AND tgname = 'trg_logs_user_immutable';
    `,
  ]);

  const role = roleRows[0];
  const rlsMap = new Map(rlsRows.map((row) => [row.tablename, row.rowsecurity]));
  const tablesWithoutRls = REQUIRED_TABLES.filter((table) => rlsMap.get(table) !== true);
  const immutableTriggerReady = triggerRows.length > 0;

  console.log('=== Verificación de Seguridad PostgreSQL / Supabase ===');
  console.log(`TLS en DATABASE_URL: ${tlsStatus}`);
  console.log(
    `Rol actual: ${role?.current_user ?? 'desconocido'} (superuser=${Boolean(role?.usesuper)}, bypassrls=${Boolean(role?.rolbypassrls)})`
  );
  console.log(
    `RLS habilitado en tablas requeridas: ${tablesWithoutRls.length === 0 ? 'OK (9/9)' : `PENDIENTE (${tablesWithoutRls.join(', ')})`}`
  );
  console.log(
    `Privilegios residuales a PUBLIC/anon/authenticated: ${grantRows.length === 0 ? 'OK (0)' : `PENDIENTE (${grantRows.length} grants)`}`
  );
  console.log(
    `Trigger inmutabilidad logs_user (trg_logs_user_immutable): ${immutableTriggerReady ? 'OK' : 'PENDIENTE'}`
  );

  if (tablesWithoutRls.length > 0 || grantRows.length > 0 || !immutableTriggerReady) {
    console.log(
      '\nAcción sugerida: ejecuta scripts/harden-supabase.sql en el SQL Editor de Supabase y vuelve a correr este verificador.'
    );
  }
}

main()
  .catch((error: unknown) => {
    console.error(
      'Error verificando seguridad de la base de datos:',
      error instanceof Error ? error.message : String(error)
    );
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
