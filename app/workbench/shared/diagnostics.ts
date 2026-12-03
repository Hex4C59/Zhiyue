export interface DiagnosticEntry {
  id: string;
  createdAt: string | null;
  level: 'warning' | 'error';
  source: 'http' | 'frontend' | 'download' | 'translation';
  context: string;
  status: number | null;
  message: string;
  review?: { state: 'verified' | 'pending'; summary: string; checkedAt: string; evidence: string };
}
