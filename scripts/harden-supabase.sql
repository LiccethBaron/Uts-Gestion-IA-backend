-- ============================================================================
-- Script Idempotente de Endurecimiento SQL para PostgreSQL / Supabase (A-01)
-- Proyecto: Plataforma de Gestión Documental y Búsqueda Semántica UTS
-- Cumplimiento: AGENTS.md §4 (Inmutabilidad RF-14, Mínimo Privilegio y RLS)
-- ============================================================================
-- Ejecutar en Supabase SQL Editor (o vía psql con rol administrador).
-- Es seguro re-ejecutarlo múltiples veces.

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Revocar privilegios residuales (incl. TRUNCATE, TRIGGER, REFERENCES)
--    de roles públicos de Supabase PostgREST sobre todas las tablas del esquema public
-- ----------------------------------------------------------------------------
REVOKE ALL PRIVILEGES ON TABLE
  public.roles,
  public.usuarios,
  public.carpetas,
  public.documentos,
  public.documento_lectura,
  public.documento_vector,
  public.logs_user,
  public.logs_sincronizacion_cron_j,
  public.detalles_sincronizacion_cron_j
FROM PUBLIC, anon, authenticated;

REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public
FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Habilitar Row Level Security (RLS) en las 9 tablas oficiales
--    Al no existir políticas permisivas para anon/authenticated, la Data API
--    pública de Supabase queda bloqueada por defecto mientras el backend
--    Express/Prisma continúa operando normalmente.
-- ----------------------------------------------------------------------------
ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usuarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.carpetas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documentos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documento_lectura ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documento_vector ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.logs_user ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.logs_sincronizacion_cron_j ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.detalles_sincronizacion_cron_j ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 3. Blindaje SQL de inmutabilidad sobre `logs_user` (RF-14)
--    - Bloquea DELETE de forma absoluta.
--    - Bloquea UPDATE salvo la transición automática FK `ON DELETE SET NULL`
--      cuando se elimina un documento o usuario (solo permite pasar
--      documento_id o user_id de NOT NULL a NULL manteniendo intactos todos
--      los demás campos de auditoría).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_logs_user_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Operación prohibida: la tabla logs_user es inmutable (RF-14).';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Permitir únicamente el efecto referencial ON DELETE SET NULL sobre documento_id o user_id
    IF NEW.id = OLD.id
       AND NEW.accion IS NOT DISTINCT FROM OLD.accion
       AND NEW.entidad IS NOT DISTINCT FROM OLD.entidad
       AND NEW.contenido_anterior IS NOT DISTINCT FROM OLD.contenido_anterior
       AND NEW.contenido_nuevo IS NOT DISTINCT FROM OLD.contenido_nuevo
       AND NEW.fecha_creacion IS NOT DISTINCT FROM OLD.fecha_creacion
       AND (
         (OLD.documento_id IS NOT NULL AND NEW.documento_id IS NULL AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id)
         OR
         (OLD.user_id IS NOT NULL AND NEW.user_id IS NULL AND NEW.documento_id IS NOT DISTINCT FROM OLD.documento_id)
       )
    THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Operación prohibida: los registros de auditoría en logs_user no pueden modificarse (RF-14).';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_logs_user_immutable ON public.logs_user;

CREATE TRIGGER trg_logs_user_immutable
BEFORE UPDATE OR DELETE ON public.logs_user
FOR EACH ROW
EXECUTE FUNCTION public.prevent_logs_user_mutation();

-- ----------------------------------------------------------------------------
-- 4. (OPCIONAL - Recomendado en producción) Rol de mínimo privilegio para la API
--    Descomentar y reemplazar la contraseña fuerte antes de usar un rol dedicado
--    en DATABASE_URL en lugar del rol `postgres`.
-- ----------------------------------------------------------------------------
/*
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'uts_app_user') THEN
    CREATE ROLE uts_app_user LOGIN PASSWORD 'REEMPLAZAR_POR_CLAVE_FUERTE_32_CHARS' NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO uts_app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.roles,
  public.usuarios,
  public.carpetas,
  public.documentos,
  public.documento_lectura,
  public.documento_vector,
  public.logs_sincronizacion_cron_j,
  public.detalles_sincronizacion_cron_j
TO uts_app_user;

-- Auditoría de usuarios: estrictamente append-only (INSERT + SELECT)
GRANT SELECT, INSERT ON TABLE public.logs_user TO uts_app_user;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO uts_app_user;
*/

COMMIT;

-- ----------------------------------------------------------------------------
-- 5. Verificación posterior (solo lectura)
-- ----------------------------------------------------------------------------
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename ASC;

SELECT grantee, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND grantee IN ('PUBLIC', 'anon', 'authenticated')
ORDER BY table_name, grantee, privilege_type;

SELECT tgname, tgrelid::regclass::text AS tabla
FROM pg_trigger
WHERE NOT tgisinternal
  AND tgrelid = 'public.logs_user'::regclass;
