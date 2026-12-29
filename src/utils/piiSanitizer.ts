/**
 * Utilidad de sanitización de datos personales sensibles (PII)
 * Cumple con la Regla IA-03 (RF-14 / Ética UTS)
 */
export class PIISanitizer {
  // Regex para NIT con dígito de verificación o cédulas con separador de miles (ej. 1.098.765.432, 900.123.456-7)
  private static readonly FORMATTED_ID_REGEX =
    /\b(?:\d{1,3}(?:\.\d{3}){2,3}(?:-\d)?|\d{9}-\d)\b/g;

  // Regex para números de documento colombianos sin separadores (entre 6 y 10 dígitos)
  private static readonly CEDULA_REGEX = /\b\d{6,10}\b/g;

  // Regex para correos electrónicos
  private static readonly EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

  // Regex para números telefónicos y móviles en Colombia
  private static readonly PHONE_REGEX = /\b(?:\+57\s?)?(?:3\d{9}|[1-9]\d{6})\b/g;

  public static sanitize(text: string): string {
    if (!text) return '';

    return text
      .replace(this.EMAIL_REGEX, '[CORREO_ANONIMIZADO]')
      .replace(this.PHONE_REGEX, '[TELEFONO_ANONIMIZADO]')
      .replace(this.FORMATTED_ID_REGEX, '[DOC_ANONIMIZADO]')
      .replace(this.CEDULA_REGEX, '[DOC_ANONIMIZADO]');
  }
}

