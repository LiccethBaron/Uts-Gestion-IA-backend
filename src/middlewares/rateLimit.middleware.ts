import rateLimit from 'express-rate-limit';

/**
 * Limitador de tasa para peticiones públicas de búsqueda y visualización
 * (Protección contra ataques DoS y scraping masivo)
 */
export const publicApiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: 200, // Límite de 200 peticiones por ventana
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Has excedido el límite de consultas permitidas. Por favor intenta más tarde.',
  },
});

/**
 * Limitador estricto para intentos de autenticación administrativa
 * (Prevención de ataques de fuerza bruta sin penalizar logins válidos bajo NAT institucional)
 */
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: 10, // Máximo 10 intentos fallidos
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Demasiados intentos de inicio de sesión. Por motivos de seguridad, tu acceso temporal ha sido bloqueado.',
  },
});

/**
 * Limitador para endpoints de automatización interna (webhooks y sincronización cron)
 */
export const automationRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Se ha excedido el límite de solicitudes de sincronización automática.',
  },
});

