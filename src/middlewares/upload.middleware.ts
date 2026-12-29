import path from 'path';
import multer from 'multer';
import { type Request, type Response, type NextFunction } from 'express';
import { AppError } from '../utils/appError.js';

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_FILENAME_STEM_LENGTH = 160;
const ALLOWED_EXTENSIONS = new Set(['.pdf', '.docx', '.doc', '.xlsx', '.xls']);

const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04] as const; // PK\x03\x04 (.docx / .xlsx)
const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0] as const; // D0 CF 11 E0 (.doc / .xls)
const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

const matchesBytesAt = (
  buffer: Buffer,
  offset: number,
  signature: readonly number[]
): boolean => {
  if (buffer.length < offset + signature.length) {
    return false;
  }
  return signature.every((byte, idx) => buffer[offset + idx] === byte);
};

/**
 * Repara nombres decodificados por busboy/multer como Latin-1 cuando originalmente eran UTF-8
 * (ej. "EvaluaciÃ³n.docx" -> "Evaluación.docx") y aplica normalización Unicode NFC.
 */
const decodeFilenameUtf8 = (rawName: string): string => {
  let candidate = rawName;
  if (/[ÃÂâ]/.test(rawName) && !/[^\u0000-\u00ff]/.test(rawName)) {
    const decoded = Buffer.from(rawName, 'latin1').toString('utf8');
    if (!decoded.includes('\uFFFD')) {
      candidate = decoded;
    }
  }
  return candidate.normalize('NFC');
};

/**
 * Sanitiza el nombre del archivo cargado eliminando separadores de ruta, secuencias `..`,
 * caracteres de control y símbolos prohibidos (PDG-90).
 */
export const sanitizeUploadedFilename = (rawName: string): string => {
  const normalized = decodeFilenameUtf8(rawName ?? '');
  const withoutControls = normalized.replace(/[\u0000-\u001f\u007f]/g, '');
  const baseName = path.posix.basename(withoutControls.replace(/\\/g, '/')).trim();

  const ext = path.posix.extname(baseName).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new AppError(
      'Formato de archivo no permitido. Solo se admiten .pdf, .docx, .doc, .xlsx y .xls',
      400
    );
  }

  const rawStem = baseName.slice(0, baseName.length - ext.length);
  const cleanStem = rawStem
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, MAX_FILENAME_STEM_LENGTH)
    .trim();

  if (!cleanStem || cleanStem === '.' || cleanStem === '..') {
    throw new AppError('El nombre del archivo enviado no es válido', 400);
  }

  return `${cleanStem}${ext}`;
};

/**
 * Valida la firma binaria real (magic bytes) del buffer contra la extensión declarada (PDG-90).
 */
export const hasValidMagicBytes = (buffer: Buffer, ext: string): boolean => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return false;
  }

  const normalizedExt = ext.toLowerCase();

  switch (normalizedExt) {
    case '.pdf': {
      const startOffset = matchesBytesAt(buffer, 0, UTF8_BOM) ? UTF8_BOM.length : 0;
      return matchesBytesAt(buffer, startOffset, PDF_SIGNATURE);
    }
    case '.docx':
    case '.xlsx':
      return matchesBytesAt(buffer, 0, ZIP_SIGNATURE);
    case '.doc':
      return matchesBytesAt(buffer, 0, OLE2_SIGNATURE);
    case '.xls': {
      const isOle2 = matchesBytesAt(buffer, 0, OLE2_SIGNATURE);
      const isLegacyBiff =
        buffer[0] === 0x09 &&
        (buffer[1] === 0x00 || buffer[1] === 0x02 || buffer[1] === 0x04 || buffer[1] === 0x08);
      return isOle2 || isLegacyBiff;
    }
    default:
      return false;
  }
};

const storage = multer.memoryStorage();

const uploader = multer({
  storage,
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      cb(
        new AppError(
          'Formato de archivo no permitido. Solo se admiten .pdf, .docx, .doc, .xlsx y .xls',
          400
        )
      );
      return;
    }
    cb(null, true);
  },
});

const singleFileMiddleware = uploader.single('file');

/**
 * Middleware para procesar un archivo opcional en campo `file` (multipart/form-data),
 * sanitizar su nombre UTF-8 y verificar su firma binaria (magic bytes) antes de llegar al controlador.
 */
export const uploadDocumentFile = (req: Request, res: Response, next: NextFunction): void => {
  singleFileMiddleware(req, res, (err: unknown) => {
    if (!err) {
      if (req.file) {
        try {
          const safeFilename = sanitizeUploadedFilename(req.file.originalname);
          const ext = path.posix.extname(safeFilename).toLowerCase();

          if (!req.file.buffer || req.file.buffer.length === 0) {
            next(new AppError('El archivo enviado está vacío', 400));
            return;
          }

          if (!hasValidMagicBytes(req.file.buffer, ext)) {
            next(
              new AppError(
                `El contenido binario del archivo no corresponde a un documento ${ext.toUpperCase()} válido`,
                400
              )
            );
            return;
          }

          req.file.originalname = safeFilename;
        } catch (validationError: unknown) {
          next(validationError);
          return;
        }
      }

      next();
      return;
    }

    if (err instanceof AppError) {
      next(err);
      return;
    }

    if (err instanceof multer.MulterError) {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'El archivo supera el tamaño máximo permitido de 25 MB'
          : `Error al procesar el archivo adjunto: ${err.message}`;
      next(new AppError(message, 400));
      return;
    }

    next(new AppError('No fue posible procesar el archivo enviado', 400));
  });
};
