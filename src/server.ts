import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { env } from './config/env.js';

const app = createApp();
const PORT = env.PORT || 4173;

const isRunningUnderViteCli = (): boolean => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const normalized = path.resolve(entryArg).replace(/\\/g, '/').toLowerCase();
  return normalized.includes('/vite/bin/vite');
};

const isDirectExecution = (): boolean => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;

  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const entryFile = path.resolve(entryArg);

  return process.platform === 'win32'
    ? currentFile.toLowerCase() === entryFile.toLowerCase()
    : currentFile === entryFile;
};

// Levanta el listener HTTP estándar de Node cuando se ejecuta el bundle compilado
// (start/preview/PM2/producción), evitando duplicar puerto bajo Vite dev server (HMR).
const shouldStartListener = !process.env.VERCEL &&
  !isRunningUnderViteCli() &&
  (isDirectExecution() || env.NODE_ENV === 'production' || Boolean(process.env.pm_id));

if (shouldStartListener) {
  app.listen(PORT, (error?: Error) => {
    if (error) {
      const errCode = (error as NodeJS.ErrnoException).code;
      if (errCode === 'EADDRINUSE') {
        console.error(
          `[UTS-BACKEND] Error: el puerto ${PORT} ya está en uso (EADDRINUSE). Cierra el proceso que ocupa el puerto ${PORT} o cambia PORT en .env.`
        );
      } else {
        console.error(`[UTS-BACKEND] Error al iniciar el servidor en el puerto ${PORT}:`, error);
      }
      process.exit(1);
    }

    console.log(
      `[UTS-BACKEND] Servidor en ejecución en http://localhost:${PORT} (env=${env.NODE_ENV})`
    );
  });
}

// Requerido por vite-plugin-node para recarga en caliente (HMR) en desarrollo
export const viteNodeApp = app;
