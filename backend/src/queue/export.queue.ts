import { JobsOptions } from 'bullmq';
import { config } from '@/config';
import { logger } from '@/utils/logger';
import { BaseQueue } from './base-queue';
import type { ExportJobData } from '@/types/queue.types';

/**
 * Export Queue - Manages video export job queue
 *
 * Extends BaseQueue which provides: Redis connection, no-op shim,
 * getStats, getQueueInfo, pause, resume, clean, close, and event handlers.
 */
class ExportQueue extends BaseQueue<ExportJobData> {
  constructor() {
    super('export-queue', {
      removeOnComplete: 50,
      removeOnFail: 100,
      attempts: 2,
      backoff: { type: 'exponential', delay: 3000 },
      delay: 0,
    });
  }

  /**
   * Override getQueueInfo to include export-specific fields.
   */
  async getQueueInfo() {
    try {
      const stats = await this.getStats();
      return {
        ...stats,
        queueName: 'export-queue',
        concurrency: config.queue.export.concurrency,
        isHealthy: stats.failed < 10,
      };
    } catch (error) {
      logger.error('Failed to get export queue info', {
        error: (error as Error).message,
      });
      return null;
    }
  }

  /**
   * Add an export job to the queue
   */
  async addExportJob(
    jobData: ExportJobData,
    options: { priority?: number; delay?: number; attempts?: number } = {},
  ) {
    try {
      const jobOptions: JobsOptions = {
        priority: options.priority ?? 5,
        delay: options.delay ?? 0,
        attempts: options.attempts ?? 2,
        removeOnComplete: 50,
        removeOnFail: 100,
        backoff: { type: 'exponential', delay: 3000 },
      };

      const enhancedJobData = {
        ...jobData,
        queuedAt: new Date().toISOString(),
      };

      const job = await this.queue.add('export-video', enhancedJobData, jobOptions);

      logger.info('Export job added to queue', {
        queueJobId: job.id,
        exportJobId: jobData.exportJobId,
        exportType: jobData.exportType,
        resolution: jobData.resolution,
      });

      return { jobId: job.id };
    } catch (error) {
      logger.error('Failed to add export job to queue', {
        exportJobId: jobData.exportJobId,
        error: (error as Error).message,
      });
      throw new Error(`Failed to queue export: ${(error as Error).message}`);
    }
  }
}

export const exportQueue = new ExportQueue();

export type { ExportJobData };
