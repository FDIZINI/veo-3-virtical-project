import { JobsOptions } from 'bullmq';
import { config } from '@/config';
import { logger } from '@/utils/logger';
import { BaseQueue } from './base-queue';
import type { GenerationJobData } from '@/types/queue.types';

/**
 * Generation Queue - Manages video generation job queue
 *
 * Extends BaseQueue which provides: Redis connection, no-op shim,
 * getStats, getQueueInfo, pause, resume, clean, close, and event handlers.
 */
class GenerationQueue extends BaseQueue<GenerationJobData> {
  constructor() {
    super('generation-queue', {
      removeOnComplete: 20,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      delay: 0,
    });
  }

  /**
   * Override getQueueInfo to include generation-specific fields.
   */
  async getQueueInfo() {
    try {
      const stats = await this.getStats();
      const waitTime = await this.estimateWaitTime();

      return {
        ...stats,
        estimatedWaitTime: waitTime,
        concurrency: config.queue.generation.concurrency,
        queueName: 'generation-queue',
        isHealthy: await this.isHealthy(),
      };
    } catch (error) {
      logger.error('Failed to get queue info', { error: (error as Error).message });
      return null;
    }
  }

  // Alias kept for callers that use `cleanup` instead of `clean`
  async cleanup(olderThan: number = 24 * 60 * 60 * 1000): Promise<void> {
    return this.clean(olderThan);
  }

  /**
   * Add a new generation job to the queue
   */
  async addGenerationJob(
    jobData: GenerationJobData,
    options: {
      priority?: number;
      delay?: number;
      attempts?: number;
      webhook?: string;
    } = {},
  ) {
    try {
      const jobOptions: JobsOptions = {
        priority: this.getPriorityScore(jobData.priority || 'normal'),
        delay: options.delay || 0,
        attempts: options.attempts || 3,
        removeOnComplete: 20,
        removeOnFail: 50,
        backoff: { type: 'exponential', delay: 5000 },
      };

      const enhancedJobData = {
        ...jobData,
        queuedAt: new Date().toISOString(),
        webhook: options.webhook,
        estimatedProcessingTime: this.estimateProcessingTime(jobData),
      };

      const job = await this.queue.add('generate-video', enhancedJobData, jobOptions);

      logger.info('Generation job added to queue', {
        jobId: job.id,
        generationId: jobData.generationId,
        userId: jobData.userId,
        priority: jobData.priority,
        mode: jobData.mode,
        duration: jobData.duration,
        estimatedTime: enhancedJobData.estimatedProcessingTime,
      });

      return {
        jobId: job.id,
        estimatedWaitTime: await this.estimateWaitTime(),
        queuePosition: await this.getQueuePosition(job.id!),
      };
    } catch (error) {
      logger.error('Failed to add generation job to queue', {
        generationId: jobData.generationId,
        error: (error as Error).message,
      });
      throw new Error(`Failed to queue generation: ${(error as Error).message}`);
    }
  }

  /**
   * Cancel a generation job
   */
  async cancelJob(jobId: string): Promise<boolean> {
    try {
      const job = await this.queue.getJob(jobId);

      if (!job) {
        logger.warn('Attempted to cancel non-existent job', { jobId });
        return false;
      }

      if (await job.isCompleted()) {
        logger.warn('Attempted to cancel completed job', { jobId });
        return false;
      }

      await job.remove();
      logger.info('Generation job cancelled', { jobId, generationId: job.data.generationId });
      return true;
    } catch (error) {
      logger.error('Failed to cancel generation job', {
        jobId,
        error: (error as Error).message,
      });
      return false;
    }
  }

  /**
   * Retry a failed job
   */
  async retryJob(jobId: string): Promise<boolean> {
    try {
      const job = await this.queue.getJob(jobId);

      if (!job) {
        logger.warn('Attempted to retry non-existent job', { jobId });
        return false;
      }

      if (!(await job.isFailed())) {
        logger.warn('Attempted to retry non-failed job', { jobId });
        return false;
      }

      await job.retry();
      logger.info('Generation job retried', { jobId, generationId: job.data.generationId });
      return true;
    } catch (error) {
      logger.error('Failed to retry generation job', {
        jobId,
        error: (error as Error).message,
      });
      return false;
    }
  }

  /**
   * Get job status and details
   */
  async getJobStatus(jobId: string) {
    try {
      const job = await this.queue.getJob(jobId);
      if (!job) return null;

      const state = await job.getState();
      return {
        jobId: job.id,
        generationId: job.data.generationId,
        state,
        progress: job.progress,
        data: job.data,
        processedOn: job.processedOn,
        finishedOn: job.finishedOn,
        failedReason: job.failedReason,
        attemptsMade: job.attemptsMade,
        opts: job.opts,
      };
    } catch (error) {
      logger.error('Failed to get job status', {
        jobId,
        error: (error as Error).message,
      });
      return null;
    }
  }

  /**
   * Get jobs by user ID
   */
  async getJobsByUser(userId: string, limit: number = 50) {
    try {
      const jobs = await this.queue.getJobs(
        ['waiting', 'active', 'completed', 'failed'],
        0,
        limit,
      );

      return jobs
        .filter((job) => job.data.userId === userId)
        .map((job) => ({
          jobId: job.id,
          generationId: job.data.generationId,
          state: job.opts.delay ? 'delayed' : 'waiting',
          progress: job.progress,
          createdAt: new Date(job.timestamp),
          processedOn: job.processedOn ? new Date(job.processedOn) : null,
          finishedOn: job.finishedOn ? new Date(job.finishedOn) : null,
          failedReason: job.failedReason,
        }));
    } catch (error) {
      logger.error('Failed to get jobs by user', {
        userId,
        error: (error as Error).message,
      });
      return [];
    }
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  private estimateProcessingTime(jobData: GenerationJobData): number {
    let baseTime = 120;
    baseTime += jobData.duration * 15;
    if (jobData.referenceImageUrl) baseTime += 30;
    if (jobData.useFastModel) baseTime *= 0.6;
    if (jobData.mode === 'VERTICAL_FIRST') baseTime *= 1.1;
    return Math.round(baseTime);
  }

  private async estimateWaitTime(): Promise<number> {
    try {
      const stats = await this.getStats();
      const avgProcessingTime = 180;
      const concurrency = config.queue.generation.concurrency;

      if (stats.waiting === 0) return 0;

      const availableSlots = Math.max(concurrency - stats.active, 0);
      return availableSlots > 0
        ? Math.ceil(stats.waiting / availableSlots) * avgProcessingTime
        : stats.waiting * avgProcessingTime;
    } catch (error) {
      logger.error('Failed to estimate wait time', { error: (error as Error).message });
      return 300;
    }
  }

  private async getQueuePosition(jobId: string): Promise<number> {
    try {
      const waitingJobs = await this.queue.getWaiting();
      const position = waitingJobs.findIndex((job) => job.id === jobId);
      return position >= 0 ? position + 1 : 0;
    } catch (error) {
      logger.error('Failed to get queue position', {
        jobId,
        error: (error as Error).message,
      });
      return 0;
    }
  }

  private getPriorityScore(priority: 'low' | 'normal' | 'high'): number {
    const priorities = { low: 1, normal: 5, high: 10 };
    return priorities[priority] || priorities.normal;
  }

  private async isHealthy(): Promise<boolean> {
    try {
      await (this.queue as any).client.ping();
      const stats = await this.getStats();
      return stats.failed < 10;
    } catch (error) {
      logger.error('Queue health check failed', { error: (error as Error).message });
      return false;
    }
  }
}

export const generationQueue = new GenerationQueue();
export { GenerationQueue };
