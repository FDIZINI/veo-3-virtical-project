import { Queue, QueueOptions } from 'bullmq';
import { config } from '@/config';
import { logger } from '@/utils/logger';
import { getRedisConnection } from '@/utils/redis';
import type { QueueStats } from '@/types/queue.types';

/**
 * Abstract base queue that encapsulates the boilerplate shared by every
 * BullMQ queue in this project:
 *
 *  - Redis connection setup (via shared getRedisConnection())
 *  - No-op shim when queues are disabled
 *  - getStats / getQueueInfo / pause / resume / clean / close
 *  - Standard event-handler wiring
 *
 * Subclasses only need to provide queue-specific job-adding logic and any
 * extra methods.
 */
export abstract class BaseQueue<TJobData> {
  protected queue: Queue<TJobData>;

  constructor(
    protected readonly queueName: string,
    defaultJobOptions: QueueOptions['defaultJobOptions'] = {},
  ) {
    if (!config.queuesEnabled) {
      this.queue = this.createNoOpShim();
      logger.warn(`Queues are disabled; using no-op ${queueName}`);
      return;
    }

    const queueOptions: QueueOptions = {
      connection: getRedisConnection(),
      defaultJobOptions,
    };

    this.queue = new Queue(this.queueName, queueOptions);
    this.setupEventHandlers();

    logger.info(`${queueName} initialized`, {
      queueName: this.queueName,
      redis: config.redis.url,
    });
  }

  // -------------------------------------------------------------------
  // Stats & info
  // -------------------------------------------------------------------

  async getStats(): Promise<QueueStats> {
    try {
      const [waiting, active, completed, failed, delayed, paused] =
        await Promise.all([
          this.queue.getWaiting(),
          this.queue.getActive(),
          this.queue.getCompleted(),
          this.queue.getFailed(),
          this.queue.getDelayed(),
          this.queue.isPaused(),
        ]);

      return {
        waiting: waiting.length,
        active: active.length,
        completed: completed.length,
        failed: failed.length,
        delayed: delayed.length,
        paused,
      };
    } catch (error) {
      logger.error(`Failed to get ${this.queueName} stats`, {
        error: (error as Error).message,
      });
      return { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0, paused: false };
    }
  }

  async getQueueInfo() {
    try {
      const stats = await this.getStats();
      return {
        ...stats,
        queueName: this.queueName,
        isHealthy: stats.failed < 10,
      };
    } catch (error) {
      logger.error(`Failed to get ${this.queueName} info`, {
        error: (error as Error).message,
      });
      return null;
    }
  }

  // -------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------

  async pause(): Promise<void> {
    await this.queue.pause();
    logger.info(`${this.queueName} paused`);
  }

  async resume(): Promise<void> {
    await this.queue.resume();
    logger.info(`${this.queueName} resumed`);
  }

  async clean(olderThanMs: number = 24 * 60 * 60 * 1000): Promise<void> {
    try {
      await this.queue.clean(olderThanMs, 100, 'completed');
      await this.queue.clean(olderThanMs * 3, 200, 'failed');
      logger.info(`${this.queueName} cleanup completed`, {
        olderThan: olderThanMs / (60 * 60 * 1000) + ' hours',
      });
    } catch (error) {
      logger.warn(`${this.queueName} cleanup failed`, {
        error: (error as Error).message,
      });
    }
  }

  async close(): Promise<void> {
    await this.queue.close();
    logger.info(`${this.queueName} closed`);
  }

  // -------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------

  private setupEventHandlers(): void {
    this.queue.on('error', (error) => {
      logger.error(`${this.queueName} error`, {
        error: error.message,
        stack: (error as any).stack,
      });
    });

    this.queue.on('waiting', (job) => {
      logger.debug(`${this.queueName} job waiting`, { jobId: job.id as string });
    });
  }

  /**
   * Minimal shim so that callers work even when Redis/queues are disabled.
   */
  private createNoOpShim(): Queue<TJobData> {
    return {
      add: async () => ({ id: 'noop', isCompleted: async () => true }),
      getWaiting: async () => [],
      getActive: async () => [],
      getCompleted: async () => [],
      getFailed: async () => [],
      getDelayed: async () => [],
      isPaused: async () => false,
      pause: async () => {},
      resume: async () => {},
      clean: async () => {},
      close: async () => {},
      getJob: async () => null,
      getJobs: async () => [],
      on: () => this,
      client: { ping: async () => 'PONG' },
    } as unknown as Queue<TJobData>;
  }
}
