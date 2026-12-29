import crypto from 'crypto';
import express from 'express';
import { env } from './config/env.js';
import { prisma } from './config/database.js';
import { VectorRepository } from './repositories/vector.repository.js';
import { DocumentRepository } from './repositories/document.repository.js';
import { UserRepository } from './repositories/user.repository.js';
import { AuditRepository } from './repositories/audit.repository.js';
import { AIService } from './services/ai.service.js';
import { SearchService } from './services/search.service.js';
import { DropboxService } from './services/dropbox.service.js';
import { ParserService } from './services/parser.service.js';
import { SyncService } from './services/sync.service.js';
import { AuthService } from './services/auth.service.js';

import { SearchController } from './controllers/search.controller.js';
import { DocumentController } from './controllers/document.controller.js';
import { AuthController } from './controllers/auth.controller.js';
import { AdminController } from './controllers/admin.controller.js';
import { WebhookController } from './controllers/webhook.controller.js';

import { corsMiddleware } from './middlewares/cors.middleware.js';
import { helmetMiddleware } from './middlewares/helmet.middleware.js';
import { validateRequest } from './middlewares/validator.middleware.js';
import { errorHandler } from './middlewares/errorHandler.middleware.js';
import { createAuthenticateJWT, createOptionalAuthenticateJWT } from './middlewares/auth.middleware.js';
import { requireRole } from './middlewares/rbac.middleware.js';
import { auditQuery } from './middlewares/audit.middleware.js';
import {
  publicApiRateLimiter,
  authRateLimiter,
  automationRateLimiter,
} from './middlewares/rateLimit.middleware.js';
import { validateDropboxWebhook } from './middlewares/dropboxWebhook.middleware.js';
import { uploadDocumentFile } from './middlewares/upload.middleware.js';

import { SearchQuerySchema } from './dtos/search.dto.js';
import {
  LoginSchema,
  CreateUserSchema,
  ListUsersQuerySchema,
  UpdateUserParamsSchema,
  UpdateUserSchema,
} from './dtos/auth.dto.js';
import {
  UpdateDocumentMetadataSchema,
  LinkDropboxFileSchema,
  CreateFolderSchema,
  UpdateFolderSchema,
  AuditLogQuerySchema,
  DocumentIdParamSchema,
  FolderIdParamSchema,
  ListDocumentsQuerySchema,
  DeleteDocumentQuerySchema,
} from './dtos/document.dto.js';

/**
 * Comparación en tiempo constante (resistente a timing attacks) usando digest SHA-256 + timingSafeEqual (PDG-88).
 */
export const verifyConstantTimeSecret = (provided: string, expected: string): boolean => {
  if (!provided || !expected) {
    return false;
  }
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
};

export const createApp = () => {
  const app = express();

  // Confiar en el proxy inverso (Vercel / Nginx) para X-Forwarded-For y express-rate-limit
  app.set('trust proxy', 1);

  // 1. CORS primero (incluyendo preflight OPTIONS en Express 5), luego Helmet y JSON parser con tope explícito y captura de rawBody (PDG-87 / PDG-92)
  app.use(corsMiddleware);
  app.options('/{*splat}', corsMiddleware);
  app.use(helmetMiddleware);
  app.use(
    express.json({
      limit: '256kb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = Buffer.from(buf);
      },
    })
  );

  // 2. Inyección de Dependencias
  const vectorRepo = new VectorRepository(prisma);
  const documentRepo = new DocumentRepository(prisma);
  const userRepo = new UserRepository(prisma);
  const auditRepo = new AuditRepository(prisma);
  const aiService = new AIService();
  const dropboxService = new DropboxService();
  const parserService = new ParserService();
  const searchService = new SearchService(vectorRepo, aiService);
  const syncService = new SyncService(
    prisma,
    dropboxService,
    parserService,
    aiService,
    documentRepo,
    auditRepo
  );
  const authService = new AuthService(userRepo, auditRepo);
  const authenticateJWT = createAuthenticateJWT(authService, userRepo);
  const optionalAuthenticateJWT = createOptionalAuthenticateJWT(authService, userRepo);

  // 3. Controladores
  const searchController = new SearchController(searchService);
  const documentController = new DocumentController(dropboxService, documentRepo, syncService);
  const authController = new AuthController(authService);
  const adminController = new AdminController(syncService, vectorRepo, aiService);
  const webhookController = new WebhookController(syncService);

  // 4. Verificación de Salud (raíz, /api y /api/health para monitoreo y despliegue en Vercel)
  app.get(['/', '/api', '/api/health'], (_req, res) => {
    res.status(200).json({
      success: true,
      status: 'ok',
      service: 'uts-gestion-ia-backend',
      timestamp: new Date().toISOString(),
    });
  });

  // --- MÓDULO 1: BÚSQUEDA Y RECUPERACIÓN DOCUMENTAL (Público - Imágenes 1 y 5) ---
  // CU01 & CU02: Búsqueda Semántica por Lenguaje Natural y Filtros por Metadatos
  app.get(
    '/api/search',
    publicApiRateLimiter,
    validateRequest(SearchQuerySchema, 'query'),
    optionalAuthenticateJWT,
    auditQuery('BUSQUEDA'),
    searchController.execute
  );

  // CU03 / PDG-46: Previsualizar detalle del documento, metadatos y vigencia
  app.get(
    '/api/documents/preview/:id',
    publicApiRateLimiter,
    validateRequest(DocumentIdParamSchema, 'params'),
    documentController.getPreview
  );

  // CU04: Descargar documento original (Redirección / Enlace de descarga temporal seguro)
  app.get(
    '/api/documents/:id/download',
    publicApiRateLimiter,
    validateRequest(DocumentIdParamSchema, 'params'),
    optionalAuthenticateJWT,
    documentController.downloadDocument
  );

  // Carpetas institucionales sincronizadas desde Dropbox
  app.get('/api/folders', publicApiRateLimiter, documentController.getFolders);
  app.get(
    '/api/folders/:id',
    publicApiRateLimiter,
    validateRequest(FolderIdParamSchema, 'params'),
    documentController.getFolderById
  );

  // Archivos existentes en Dropbox dentro de una carpeta específica (para selector en UI Admin)
  app.get(
    '/api/folders/:id/dropbox-files',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(FolderIdParamSchema, 'params'),
    documentController.getFolderDropboxFiles
  );

  // CRUD Administrativo de Carpetas en Dropbox y Base de Datos
  app.post(
    '/api/folders',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(CreateFolderSchema, 'body'),
    documentController.createFolder
  );

  app.patch(
    '/api/folders/:id',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(FolderIdParamSchema, 'params'),
    validateRequest(UpdateFolderSchema, 'body'),
    documentController.updateFolder
  );

  app.delete(
    '/api/folders/:id',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(FolderIdParamSchema, 'params'),
    documentController.deleteFolder
  );

  // --- WEBHOOKS: NOTIFICACIONES AUTOMÁTICAS DE DROPBOX (PDG-87) ---
  app.all(
    '/api/webhooks/dropbox',
    automationRateLimiter,
    validateDropboxWebhook,
    webhookController.handleDropboxWebhook
  );

  // --- TAREAS EN SEGUNDO PLANO (pg_cron / Vercel Cron - PDG-88) ---
  // CU10 & CU11: Sincronización e Ingesta programada (cerrada por defecto si no existe CRON_SECRET)
  app.post('/api/cron/sync', automationRateLimiter, async (req, res, next) => {
    try {
      const configuredSecret = env.CRON_SECRET?.trim();
      if (!configuredSecret) {
        res.status(503).json({
          success: false,
          error: 'Sincronización programada no habilitada: CRON_SECRET no configurado',
        });
        return;
      }

      const rawHeader = req.headers['x-cron-key'];
      const authKey = typeof rawHeader === 'string' ? rawHeader : '';
      if (!verifyConstantTimeSecret(authKey, configuredSecret)) {
        res.status(401).json({ success: false, error: 'No autorizado para ejecutar tarea cron' });
        return;
      }

      const result = await syncService.executeSync();
      res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  });

  // --- MÓDULO 2: ADMINISTRACIÓN Y GESTIÓN DE IA (Imágenes 2 y 5) ---
  // CU05: Iniciar sesión como administrador
  app.post(
    '/api/auth/login',
    authRateLimiter,
    validateRequest(LoginSchema, 'body'),
    authController.login
  );

  // Perfil / validación de sesión JWT activa
  app.get('/api/auth/me', authenticateJWT, authController.me);

  // CU06: Catálogo de roles administrativos
  app.get(
    '/api/admin/roles',
    authenticateJWT,
    requireRole('ADMINISTRADOR'),
    authController.listRoles
  );

  // CU06: Listar y filtrar cuentas administrativas
  app.get(
    '/api/admin/users',
    authenticateJWT,
    requireRole('ADMINISTRADOR'),
    validateRequest(ListUsersQuerySchema, 'query'),
    authController.listUsers
  );

  // CU06: Crear cuenta de administrador o subadministrador
  app.post(
    '/api/admin/users',
    authenticateJWT,
    requireRole('ADMINISTRADOR'),
    validateRequest(CreateUserSchema, 'body'),
    authController.createSubadmin
  );

  // CU06: Actualizar datos, rol, contraseña o estado activo (baja lógica)
  app.patch(
    '/api/admin/users/:id',
    authenticateJWT,
    requireRole('ADMINISTRADOR'),
    validateRequest(UpdateUserParamsSchema, 'params'),
    validateRequest(UpdateUserSchema, 'body'),
    authController.updateUser
  );

  // CU06 / PDG-86: Eliminación controlada de cuentas administrativas previamente desactivadas
  app.delete(
    '/api/admin/users/:id',
    authenticateJWT,
    requireRole('ADMINISTRADOR'),
    validateRequest(UpdateUserParamsSchema, 'params'),
    authController.deleteUser
  );

  // CU07: Registrar / Modificar metadatos y reemplazar documento en Dropbox
  app.patch(
    '/api/documents/:id/metadata',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(DocumentIdParamSchema, 'params'),
    uploadDocumentFile,
    validateRequest(UpdateDocumentMetadataSchema, 'body'),
    documentController.updateMetadata
  );

  // PDG-45: Listar documentos administrativos con búsqueda, filtros y paginación
  app.get(
    '/api/documents',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(ListDocumentsQuerySchema, 'query'),
    documentController.getDocuments
  );

  // CU08: Crear / asociar / vincular archivo en Dropbox con sus metadatos
  app.post(
    '/api/documents/link-dropbox',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    uploadDocumentFile,
    validateRequest(LinkDropboxFileSchema, 'body'),
    documentController.linkDropboxFile
  );

  app.post(
    '/api/documents',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    uploadDocumentFile,
    validateRequest(LinkDropboxFileSchema, 'body'),
    documentController.linkDropboxFile
  );

  // PDG-51: Reindexación y vectorización bajo demanda
  app.post(
    '/api/documents/:id/reindex',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(DocumentIdParamSchema, 'params'),
    documentController.reindexDocument
  );

  // PDG-48: Eliminar documento físicamente en Dropbox y en PostgreSQL con auditoría
  app.delete(
    '/api/documents/:id',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(DocumentIdParamSchema, 'params'),
    validateRequest(DeleteDocumentQuerySchema, 'query'),
    documentController.deleteDocument
  );

  // CU09: Consultar historial de auditoría y cambios (LOGS_USER)
  app.get(
    '/api/admin/audit-logs',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    validateRequest(AuditLogQuerySchema, 'query'),
    adminController.getAuditLogs
  );

  // Métricas de uso y estado del índice
  app.get(
    '/api/admin/metrics',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    adminController.getMetrics
  );

  // Diagnóstico de conectividad IA y almacén vectorial pgvector/HNSW
  app.get(
    '/api/admin/ai-health',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    adminController.getAIHealth
  );

  // Disparo manual de sincronización
  app.post(
    '/api/admin/sync',
    authenticateJWT,
    requireRole('ADMINISTRADOR', 'SUBADMINISTRADOR'),
    adminController.triggerSync
  );

  // Manejo explícito de rutas no encontradas (con cabeceras CORS ya aplicadas)
  app.use((req, res) => {
    res.status(404).json({
      success: false,
      error: 'Ruta no encontrada',
      path: req.originalUrl,
    });
  });

  // Middleware global de errores
  app.use(errorHandler);

  return app;
};
