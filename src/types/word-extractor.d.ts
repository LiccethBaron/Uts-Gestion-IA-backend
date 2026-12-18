declare module 'word-extractor' {
  export interface WordExtractorTextOptions {
    filterUnicode?: boolean;
    includeFooters?: boolean;
    includeHeadersAndFooters?: boolean;
    includeBody?: boolean;
  }

  export interface WordDocument {
    getBody(options?: WordExtractorTextOptions): string;
    getFootnotes(options?: WordExtractorTextOptions): string;
    getEndnotes(options?: WordExtractorTextOptions): string;
    getHeaders(options?: WordExtractorTextOptions): string;
    getFooters(options?: WordExtractorTextOptions): string;
    getAnnotations(options?: WordExtractorTextOptions): string;
    getTextboxes(options?: WordExtractorTextOptions): string;
  }

  export default class WordExtractor {
    constructor();
    extract(source: string | Buffer): Promise<WordDocument>;
  }
}
