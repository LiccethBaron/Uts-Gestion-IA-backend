import { ensurePdfServerlessPolyfills, ensurePdfWorkerLoaded } from '../utils/pdfPolyfills.js';

export type ExtractionFailureReason =
  | 'EMPTY_FILE'
  | 'UNSUPPORTED_FORMAT'
  | 'PASSWORD_PROTECTED'
  | 'CORRUPT_FILE'
  | 'SCANNED_OR_NO_TEXT'
  | 'EXTRACTION_ERROR';

export interface ExtractedDocumentData {
  ok: boolean;
  text: string;
  metadata: Record<string, string>;
  failureReason?: ExtractionFailureReason;
  errorMessage?: string;
}

interface MammothModuleLike {
  extractRawText: (input: { buffer: Buffer }) => Promise<{
    value: string;
    messages: Array<{ type: string; message: string }>;
  }>;
}

interface ExtractedWordDocLike {
  getHeaders: (options?: { includeFooters?: boolean }) => string;
  getBody: () => string;
  getTextboxes: () => string;
  getFootnotes: () => string;
  getEndnotes: () => string;
  getFooters: () => string;
}

interface WordExtractorInstanceLike {
  extract: (input: Buffer) => Promise<ExtractedWordDocLike>;
}

type WordExtractorConstructorLike = new () => WordExtractorInstanceLike;
type XlsxModule = typeof import('xlsx');

const loadMammoth = async (): Promise<MammothModuleLike> => {
  const mod = (await import('mammoth')) as unknown as {
    default?: MammothModuleLike;
    extractRawText?: MammothModuleLike['extractRawText'];
  };

  if (typeof mod.extractRawText === 'function') {
    return { extractRawText: mod.extractRawText };
  }
  if (mod.default && typeof mod.default.extractRawText === 'function') {
    return mod.default;
  }

  throw new Error('No se pudo cargar el módulo mammoth para extracción DOCX');
};

const loadXlsx = async (): Promise<XlsxModule> => {
  const mod = (await import('xlsx')) as unknown as Partial<XlsxModule> & {
    default?: Partial<XlsxModule>;
  };

  if (typeof mod.read === 'function' && mod.utils) {
    return mod as XlsxModule;
  }
  if (mod.default && typeof mod.default.read === 'function' && mod.default.utils) {
    return mod.default as XlsxModule;
  }

  throw new Error('No se pudo cargar el módulo xlsx para extracción de hojas de cálculo');
};

const MIN_USEFUL_NON_WHITESPACE_CHARS = 20;
const MIN_USEFUL_ALPHANUMERIC_CHARS = 10;

const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04] as const;
const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0] as const;

const hasMagicBytes = (buffer: Buffer, signature: readonly number[]): boolean => {
  if (buffer.length < signature.length) return false;
  return signature.every((byte, idx) => buffer[idx] === byte);
};

const looksLikeEncryptedOleContainer = (buffer: Buffer): boolean => {
  if (!hasMagicBytes(buffer, OLE2_SIGNATURE)) return false;
  const utf16Marker = Buffer.from('EncryptedPackage', 'utf16le');
  const asciiMarker = Buffer.from('EncryptedPackage', 'ascii');
  return buffer.includes(utf16Marker) || buffer.includes(asciiMarker);
};

const DECORATIVE_CELL_REGEX = /^[\s\-_=*~•·.,:;|/\\]+$/;

const formatCellValue = (cell: unknown): string => {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) {
    return Number.isNaN(cell.getTime()) ? '' : cell.toISOString().slice(0, 10);
  }
  if (typeof cell === 'string') {
    const cleaned = cell.replace(/\s+/g, ' ').trim();
    if (!cleaned || DECORATIVE_CELL_REGEX.test(cleaned)) {
      return '';
    }
    return cleaned;
  }
  if (typeof cell === 'number' || typeof cell === 'boolean') return String(cell);
  return '';
};

const extractErrorMessage = (error: unknown): string => {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return typeof error === 'string' ? error : 'Error desconocido durante la lectura del archivo';
};

const classifyExtractionError = (
  error: unknown,
  format: string,
  buffer: Buffer
): { reason: ExtractionFailureReason; message: string } => {
  const rawMessage = extractErrorMessage(error);
  const lower = rawMessage.toLowerCase();
  const errorName = error instanceof Error ? error.name : '';

  if (
    errorName === 'PasswordException' ||
    looksLikeEncryptedOleContainer(buffer) ||
    lower.includes('password') ||
    lower.includes('encrypted') ||
    lower.includes('protected') ||
    lower.includes('cifrad')
  ) {
    return {
      reason: 'PASSWORD_PROTECTED',
      message: `El archivo .${format} está protegido con contraseña o cifrado y no puede extraerse automáticamente.`,
    };
  }

  if (
    errorName === 'InvalidPDFException' ||
    errorName === 'FormatError' ||
    lower.includes('invalid pdf') ||
    lower.includes('corrupt') ||
    lower.includes('central directory') ||
    lower.includes('zip') ||
    lower.includes('ole') ||
    lower.includes('unable to read') ||
    lower.includes('unsupported file') ||
    lower.includes('bad compressed size') ||
    lower.includes('unexpected end')
  ) {
    return {
      reason: 'CORRUPT_FILE',
      message: `El archivo .${format} está corrupto, incompleto o no corresponde a un documento válido (${rawMessage}).`,
    };
  }

  return {
    reason: 'EXTRACTION_ERROR',
    message: `No fue posible extraer texto del archivo .${format}: ${rawMessage}`,
  };
};

export class ParserService {
  private wordExtractor: WordExtractorInstanceLike | null = null;

  constructor() {}

  private async getWordExtractor(): Promise<WordExtractorInstanceLike> {
    if (this.wordExtractor) {
      return this.wordExtractor;
    }

    const mod = (await import('word-extractor')) as unknown as {
      default?: WordExtractorConstructorLike | { default?: WordExtractorConstructorLike };
    };

    const WordExtractorCtor =
      typeof mod.default === 'function'
        ? mod.default
        : typeof mod.default?.default === 'function'
          ? mod.default.default
          : null;

    if (!WordExtractorCtor) {
      throw new Error('No se pudo inicializar el extractor de documentos .doc');
    }

    this.wordExtractor = new WordExtractorCtor();
    return this.wordExtractor;
  }

  /**
   * Normaliza espacios, caracteres de control y saltos de línea excesivos.
   */
  public normalizeText(rawText: string): string {
    if (!rawText) return '';

    return rawText
      .replace(/\u0000/g, ' ')
      .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Valida que el texto extraído alcance un umbral mínimo de contenido legible
   * para detectar archivos vacíos o PDFs escaneados sin capa de texto (PDG-39).
   */
  private hasSufficientUsefulText(normalizedText: string): boolean {
    const nonWhitespaceLength = normalizedText.replace(/\s+/g, '').length;
    if (nonWhitespaceLength < MIN_USEFUL_NON_WHITESPACE_CHARS) {
      return false;
    }

    const alphaNumericLength = normalizedText.replace(/[^\p{L}\p{N}]/gu, '').length;
    return alphaNumericLength >= MIN_USEFUL_ALPHANUMERIC_CHARS;
  }

  /**
   * Extrae texto plano real a partir del buffer y la extensión del archivo (PDG-38).
   * Maneja de forma segura archivos corruptos, protegidos con contraseña, vacíos o escaneados
   * sin lanzar excepciones no controladas (PDG-39).
   */
  public async extractText(buffer: Buffer, format: string): Promise<ExtractedDocumentData> {
    const cleanFormat = format.trim().toLowerCase().replace(/^\./, '');

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return {
        ok: false,
        text: '',
        metadata: {
          parser: 'none',
          format: cleanFormat || 'unknown',
          length: '0',
          bytes: '0',
        },
        failureReason: 'EMPTY_FILE',
        errorMessage: 'El archivo está vacío (0 bytes) y no contiene texto extraíble.',
      };
    }

    try {
      let extracted: { text: string; metadata: Record<string, string> };

      switch (cleanFormat) {
        case 'pdf':
          extracted = await this.parsePdf(buffer);
          break;
        case 'docx':
          extracted = await this.parseDocx(buffer);
          break;
        case 'doc':
          extracted = await this.parseDoc(buffer);
          break;
        case 'xlsx':
        case 'xls':
          extracted = await this.parseSpreadsheet(buffer, cleanFormat);
          break;
        default:
          return {
            ok: false,
            text: '',
            metadata: {
              parser: 'unsupported',
              format: cleanFormat || 'unknown',
              length: '0',
              bytes: String(buffer.length),
            },
            failureReason: 'UNSUPPORTED_FORMAT',
            errorMessage: `Formato no soportado para extracción de texto: ${cleanFormat || 'desconocido'}`,
          };
      }

      const normalizedText = this.normalizeText(extracted.text);
      const enrichedMetadata: Record<string, string> = {
        ...extracted.metadata,
        format: cleanFormat,
        length: String(normalizedText.length),
        bytes: String(buffer.length),
      };

      if (!this.hasSufficientUsefulText(normalizedText)) {
        const scannedHint =
          cleanFormat === 'pdf'
            ? 'El documento PDF parece estar escaneado (solo imágenes) o no contiene suficiente capa de texto legible'
            : `El archivo .${cleanFormat} no contiene suficiente texto legible`;

        return {
          ok: false,
          text: '',
          metadata: enrichedMetadata,
          failureReason: 'SCANNED_OR_NO_TEXT',
          errorMessage: `${scannedHint} (mínimo ${MIN_USEFUL_NON_WHITESPACE_CHARS} caracteres útiles).`,
        };
      }

      return {
        ok: true,
        text: normalizedText,
        metadata: enrichedMetadata,
      };
    } catch (error: unknown) {
      const classified = classifyExtractionError(error, cleanFormat, buffer);
      return {
        ok: false,
        text: '',
        metadata: {
          parser: `${cleanFormat}-extractor`,
          format: cleanFormat,
          length: '0',
          bytes: String(buffer.length),
        },
        failureReason: classified.reason,
        errorMessage: classified.message,
      };
    }
  }

  private async parsePdf(buffer: Buffer): Promise<{ text: string; metadata: Record<string, string> }> {
    // 1. Garantiza polyfills (DOMMatrix, Path2D, ImageData, navigator) y precarga pdf.worker en entornos serverless (Vercel Linux sin @napi-rs/canvas)
    ensurePdfServerlessPolyfills();
    const workerUrl = await ensurePdfWorkerLoaded();

    // 2. Carga diferida para evitar inicializar pdfjs-dist en el arranque serverless
    const { PDFParse, VerbosityLevel } = await import('pdf-parse');
    if (workerUrl) {
      PDFParse.setWorker(workerUrl);
    }

    // Copia defensiva a Uint8Array para evitar transferir/mutar el Buffer original del llamador
    const dataCopy = Uint8Array.from(buffer);
    const parser = new PDFParse({
      data: dataCopy,
      verbosity: VerbosityLevel.ERRORS,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
    });

    try {
      const result = await parser.getText({
        pageJoiner: '',
      });

      const pageCount = result.total > 0 ? result.total : result.pages.length;
      const combinedText =
        result.text && result.text.trim().length > 0
          ? result.text
          : result.pages.map((page) => page.text).join('\n\n');

      return {
        text: combinedText,
        metadata: {
          parser: 'pdf-parse',
          pages: String(pageCount),
        },
      };
    } finally {
      await parser.destroy().catch(() => {
        // Liberación segura de recursos internos de pdf.js
      });
    }
  }

  private async parseDocx(buffer: Buffer): Promise<{ text: string; metadata: Record<string, string> }> {
    if (looksLikeEncryptedOleContainer(buffer)) {
      throw new Error('Encrypted DOCX container (password protected)');
    }

    // Si un archivo .doc antiguo fue renombrado como .docx, usar word-extractor de respaldo
    if (hasMagicBytes(buffer, OLE2_SIGNATURE)) {
      return this.parseDoc(buffer);
    }

    const mammoth = await loadMammoth();
    const result = await mammoth.extractRawText({ buffer });
    const warningsCount = result.messages.filter((msg) => msg.type === 'warning').length;

    return {
      text: result.value,
      metadata: {
        parser: 'mammoth',
        warnings: String(warningsCount),
      },
    };
  }

  private async parseDoc(buffer: Buffer): Promise<{ text: string; metadata: Record<string, string> }> {
    if (looksLikeEncryptedOleContainer(buffer)) {
      throw new Error('Encrypted DOC container (password protected)');
    }

    // Si un archivo .docx moderno fue renombrado como .doc, aprovechar mammoth
    if (hasMagicBytes(buffer, ZIP_SIGNATURE)) {
      return this.parseDocx(buffer);
    }

    const wordExtractor = await this.getWordExtractor();
    const doc = await wordExtractor.extract(buffer);
    const sections = [
      doc.getHeaders({ includeFooters: false }),
      doc.getBody(),
      doc.getTextboxes(),
      doc.getFootnotes(),
      doc.getEndnotes(),
      doc.getFooters(),
    ]
      .map((part) => part.trim())
      .filter((part) => part.length > 0);

    return {
      text: sections.join('\n\n'),
      metadata: {
        parser: 'word-extractor',
        sections: String(sections.length),
      },
    };
  }

  private async parseSpreadsheet(
    buffer: Buffer,
    format: 'xlsx' | 'xls'
  ): Promise<{ text: string; metadata: Record<string, string> }> {
    if (looksLikeEncryptedOleContainer(buffer)) {
      throw new Error('Encrypted spreadsheet container (password protected)');
    }

    const isZip = hasMagicBytes(buffer, ZIP_SIGNATURE);
    const isOle2 = hasMagicBytes(buffer, OLE2_SIGNATURE);
    const isLegacyBiff =
      format === 'xls' &&
      buffer.length >= 4 &&
      buffer[0] === 0x09 &&
      (buffer[1] === 0x00 || buffer[1] === 0x02 || buffer[1] === 0x04 || buffer[1] === 0x08);

    if (!isZip && !isOle2 && !isLegacyBiff) {
      throw new Error(`Invalid ${format.toUpperCase()} binary signature: corrupt or unsupported file`);
    }

    const XLSX = await loadXlsx();
    const workbook = XLSX.read(buffer, {
      type: 'buffer',
      cellDates: true,
      cellFormula: false,
      cellHTML: false,
    });

    const sheetSections: string[] = [];
    let totalRows = 0;
    let deduplicatedRows = 0;

    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) continue;

      const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        defval: '',
        blankrows: false,
      });

      const formattedRows: string[] = [];
      const seenNormalizedRows = new Set<string>();

      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        const rawCells = row.map(formatCellValue).filter((value) => value.length > 0);
        if (rawCells.length === 0) continue;

        // Compactar celdas idénticas consecutivas dentro de la misma fila (común en celdas combinadas de Excel)
        const compactCells: string[] = [];
        for (const cellText of rawCells) {
          if (compactCells.length === 0 || compactCells[compactCells.length - 1] !== cellText) {
            compactCells.push(cellText);
          }
        }

        const line = compactCells.join(' | ');
        const normalizedKey = line.toLowerCase();

        // Deduplicar filas idénticas dentro de la hoja (encabezados/pies repetidos en matrices de caracterización)
        if (seenNormalizedRows.has(normalizedKey)) {
          deduplicatedRows += 1;
          continue;
        }

        seenNormalizedRows.add(normalizedKey);
        formattedRows.push(line);
      }

      if (formattedRows.length > 0) {
        totalRows += formattedRows.length;
        sheetSections.push(`[Hoja: ${sheetName}]\n${formattedRows.join('\n')}`);
      }
    }

    return {
      text: sheetSections.join('\n\n'),
      metadata: {
        parser: 'xlsx',
        sheets: String(workbook.SheetNames.length),
        rows: String(totalRows),
        deduplicatedRows: String(deduplicatedRows),
        sheetNames: workbook.SheetNames.join(', '),
        spreadsheetFormat: format,
      },
    };
  }
}
