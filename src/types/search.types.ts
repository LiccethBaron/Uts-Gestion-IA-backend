export type DocumentFormat = 'pdf' | 'docx' | 'xlsx' | 'doc' | 'xls';

export type SearchMode = 'semantico' | 'convencional' | 'hibrido';

export type AffinityLevel = 'ALTA' | 'MEDIA' | 'BAJA';

export interface SearchRelevanceDetail {
  scoreSimilitud: number;
  scoreSemantico: number | null;
  scoreLexico: number | null;
  cumpleUmbral: boolean;
  nivelAfinidad: AffinityLevel;
}

export interface SearchFolderBreadcrumb {
  id: string;
  carpetaPadreId: string | null;
  nombre: string;
  rutaCompleta: string;
}

export interface SearchFolderItem extends SearchFolderBreadcrumb {
  totalSubcarpetas: number;
  totalDocumentos: number;
  totalDocumentosRecursivo: number;
}

export interface DocumentSearchResult {
  id: string;
  codigo: string;
  nombre: string;
  descripcion: string;
  formato: DocumentFormat;
  tipo?: string;
  anio: number;
  rutaCompleta: string;
  carpetaMadre: string;
  carpetaId: string;
  dropboxFileId: string;
  estaExcluido: boolean;
  esVigente: boolean;
  scoreSimilitud: number;
  fragmentoTexto: string | null;
  extractoVerificado?: string | null;
  numeroChunk: number | null;
  justificacion?: string;
  evidenciaSuficiente: boolean;
  modoCoincidencia: SearchMode;
  relevancia: SearchRelevanceDetail;
  createdAt?: string;
  updatedAt?: string;
}

export interface SearchPagination {
  page: number;
  limit: number;
  offset: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

export interface SearchAppliedFilters {
  q: string | null;
  modo: SearchMode;
  carpetaId: string | null;
  includeSubfolders: boolean;
  tipo: string | null;
  formato: DocumentFormat | null;
  anio: number | null;
}

export interface SearchExecutionResult {
  modo: SearchMode;
  modoSolicitado: SearchMode;
  umbralSimilitud: number;
  total: number;
  count: number;
  tiempoRespuestaMs: number;
  pagination: SearchPagination;
  filters: SearchAppliedFilters;
  currentFolder?: SearchFolderItem | null;
  breadcrumbs?: SearchFolderBreadcrumb[];
  carpetas?: SearchFolderItem[];
  data: DocumentSearchResult[];
}

export interface SearchResponse<T = DocumentSearchResult> {
  success: boolean;
  modo: SearchMode;
  modoSolicitado: SearchMode;
  umbralSimilitud: number;
  total: number;
  count: number;
  tiempoRespuestaMs: number;
  pagination: SearchPagination;
  filters: SearchAppliedFilters;
  currentFolder?: SearchFolderItem | null;
  breadcrumbs?: SearchFolderBreadcrumb[];
  carpetas?: SearchFolderItem[];
  data: T[];
}
