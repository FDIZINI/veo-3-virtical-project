/**
 * Shared type definitions used across queues and workers.
 *
 * Previously these interfaces were duplicated in generation.queue.ts,
 * export.queue.ts, generation.worker.ts, and export.worker.ts.
 */

// ---------------------------------------------------------------------------
// Queue statistics (identical shape used by both queues)
// ---------------------------------------------------------------------------

export interface QueueStats {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  paused: boolean;
}

// ---------------------------------------------------------------------------
// Generation job data (shared between queue and worker)
// ---------------------------------------------------------------------------

export interface GenerationJobData {
  generationId: string;
  userId: string;
  prompt: string;
  mode: 'VERTICAL_FIRST' | 'HORIZONTAL';
  duration: number;
  fps: number;
  resolution: string;
  backgroundMode: 'SOLID_COLOR' | 'GREENSCREEN' | 'MINIMAL_GRADIENT' | 'CUSTOM';
  referenceImageUrl?: string;
  useFastModel: boolean;
  priority?: 'low' | 'normal' | 'high';
  requestMetadata?: Record<string, any>;
}

export interface GenerationJobResult {
  success: boolean;
  generationId: string;
  outputMediaId?: string;
  veoOperationId?: string;
  processingTime: number;
  actualCost?: number;
  error?: string;
  metadata?: any;
}

// ---------------------------------------------------------------------------
// Export job data (shared between queue and worker)
// ---------------------------------------------------------------------------

export interface ExportJobData {
  exportJobId: string;
  originalJobId: string;
  userId: string;
  sourceMediaId: string;
  exportType: 'METADATA_ROTATE' | 'GUARANTEED_UPRIGHT' | 'SCALE_PAD' | 'HORIZONTAL';
  resolution: string;
  fps: number;
  preset?: string;
  crf?: number;
  cropX?: number;
  cropY?: number;
  platform?: string;
  requestMetadata?: Record<string, any>;
}

export interface ExportJobResult {
  success: boolean;
  exportJobId: string;
  outputMediaId?: string;
  processingTime: number;
  ffmpegCommand?: string;
  error?: string;
  metadata?: any;
}
