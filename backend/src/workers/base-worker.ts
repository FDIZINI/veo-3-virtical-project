import { Worker, Job, WorkerOptions } from 'bullmq';
import { config } from '@/config';
import { logger } from '@/utils/logger';
import { getRedisConnection } from '@/utils/redis';

/**
 * Abstract base worker that encapsulates boilerplate shared by every BullMQ
 * worker in this project:
 *
 *  - Redis connection setup (via shared getRedisConnection())
 *  - Worker option defaults (removeOnComplete, removeOnFail, stalled settings)
 *  - updateJobProgress helper
 *  - Standard event-handler wiring
 *  - Graceful-shutdown signal handling
 *
 * Subclasses implement `processJob` with their domain-specific logic.
 */
export abstract class BaseWorker<TJobData, TResult> {
  protected worker: Worker<TJobData, TResult>;
  protected isShuttingDown = false;

  constructor(
    protected readonly queueName: string,
    concurrency: number,
    opts: { removeOnComplete?: number; removeOnFail?: number } = {},
  ) {
    const workerOptions: WorkerOptions = {
      connection: getRedisConnection(),
      concurrency,
      removeOnComplete: { count: opts.removeOnComplete ?? 10 },
      removeOnFail: { count: opts.removeOnFail ?? 50 },
      maxStalledCount: 3,
      stalledInterval: 30000,
    };

    this.worker = new Worker(
      this.queueName,
      (job) => this.processJob(job),
      workerOptions,
    );

    this.setupEventHandlers();
    this.setupGracefulShutdown();

    logger.info(`${queueName} worker initialized`, {
      concurrency,
      redis: config.redis.url,
    });
  }

  /** Subclasses implement their job-processing pipeline here. */
  protected abstract processJob(job: Job<TJobData>): Promise<TResult>;

  // -------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------

  protected async updateJobProgress(
    job: Job<TJobData>,
    progress: number,
    message: string,
  ): Promise<void> {
    try {
      await job.updateProgress({ progress, message } as any);
      logger.debug(`${this.queueName} progress`, {
        jobId: job.id,
        progress,
        message,
      });
    } catch (error) {
      logger.warn(`Failed to update ${this.queueName} progress`, {
        jobId: job.id,
        error: (error as Error).message,
      });
    }
  }

  // -------------------------------------------------------------------
  // Event handlers
  // -------------------------------------------------------------------

  private setupEventHandlers(): void {
    this.worker.on('completed', (job) => {
      logger.info(`${this.queueName} job completed`, {
        jobId: job?.id,
      });
    });

    this.worker.on('failed', (job, error) => {
      logger.error(`${this.queueName} job failed`, {
        jobId: job?.id,
        error: error.message,
        attempts: job?.attemptsMade,
      });
    });

    this.worker.on('error', (error) => {
      logger.error(`${this.queueName} worker error`, {
        error: error.message,
      });
    });

    this.worker.on('stalled', (jobId) => {
      logger.warn(`${this.queueName} job stalled`, { jobId });
    });
  }

  // -------------------------------------------------------------------
  // Graceful shutdown
  // -------------------------------------------------------------------

  private setupGracefulShutdown(): void {
    const shutdown = async (signal: string) => {
      if (this.isShuttingDown) {
        logger.info(`Received ${signal} again, forcing exit...`);
        process.exit(1);
      }

      logger.info(`${this.queueName} worker received ${signal}, shutting down...`);
      this.isShuttingDown = true;

      const timeout = setTimeout(() => {
        logger.error(`${this.queueName} shutdown timeout, forcing exit`);
        process.exit(1);
      }, 30_000);

      try {
        await this.worker.close();
        logger.info(`${this.queueName} worker shut down gracefully`);
      } catch (error) {
        logger.error(`Error during ${this.queueName} shutdown`, {
          error: (error as Error).message,
        });
      } finally {
        clearTimeout(timeout);
      }
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }

  /** Cleanly close the underlying BullMQ worker. */
  async close(): Promise<void> {
    this.isShuttingDown = true;
    await this.worker.close();
    logger.info(`${this.queueName} worker closed`);
  }
}
