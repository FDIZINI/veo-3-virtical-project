import { Job } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import { veoService } from '@/services/veo.service';
import { storageService } from '@/services/storage.service';
import { pollingService } from '@/services/polling.service';
import { logger, Timer } from '@/utils/logger';
import { config } from '@/config';
import { VeoGenerationRequest, VeoJobStatus } from '@/types/veo.types';
import { BaseWorker } from './base-worker';
import type { GenerationJobData, GenerationJobResult } from '@/types/queue.types';

/**
 * Generation Worker - Processes video generation jobs in background
 *
 * Extends BaseWorker which provides: Redis connection setup, standard
 * event handlers, graceful shutdown, and updateJobProgress helper.
 */

const prisma = new PrismaClient();

class GenerationWorker extends BaseWorker<GenerationJobData, GenerationJobResult> {
  constructor() {
    super('generation-queue', config.queue.generation.concurrency, {
      removeOnComplete: 10,
      removeOnFail: 50,
    });
  }

  /**
   * Process a single generation job
   */
  protected async processJob(job: Job<GenerationJobData>): Promise<GenerationJobResult> {
    const timer = new Timer('generation-job', {
      jobId: job.id,
      generationId: job.data.generationId,
      userId: job.data.userId,
    });

    logger.info('Starting generation job', {
      jobId: job.id,
      generationId: job.data.generationId,
      userId: job.data.userId,
      mode: job.data.mode,
      duration: job.data.duration,
    });

    try {
      await this.updateJobProgress(job, 5, 'Initializing generation...');
      await this.updateGenerationStatus(job.data.generationId, 'PROCESSING', 5);

      await this.updateJobProgress(job, 10, 'Preparing API request...');
      const veoRequest = this.buildVeoRequest(job.data);

      await this.updateJobProgress(job, 15, 'Submitting to Veo 3 API...');
      const veoResponse = await veoService.generateVideo(veoRequest);

      logger.veoApi('Veo 3 generation started', {
        jobId: job.id,
        generationId: job.data.generationId,
        operationId: veoResponse.operationId,
        estimatedTime: veoResponse.estimatedCompletionTime,
      });

      await this.updateGenerationOperationId(job.data.generationId, veoResponse.operationId);

      await this.updateJobProgress(job, 20, 'AI is generating your video...');
      const completedOperation = await this.pollForCompletionEnhanced(
        job,
        veoResponse.operationId,
        veoResponse.estimatedCompletionTime,
      );

      if (!completedOperation.videoUrl) {
        throw new Error('Video generation completed but no video URL received');
      }

      await this.updateJobProgress(job, 85, 'Downloading generated video...');
      const filename = this.generateFilename(job.data);
      const storagePath = await veoService.downloadVideo(completedOperation.videoUrl, filename);

      await this.updateJobProgress(job, 95, 'Finalizing video...');
      const mediaRecord = await this.createMediaRecord(job.data, storagePath, filename);

      await this.updateJobProgress(job, 100, 'Generation completed!');
      await this.updateGenerationCompleted(
        job.data.generationId,
        mediaRecord.id,
        veoResponse.estimatedCompletionTime,
      );

      const processingTime = timer.end('Generation completed successfully');

      logger.info('Generation job completed', {
        jobId: job.id,
        generationId: job.data.generationId,
        mediaId: mediaRecord.id,
        processingTime,
        operationId: veoResponse.operationId,
      });

      return {
        success: true,
        generationId: job.data.generationId,
        outputMediaId: mediaRecord.id,
        veoOperationId: veoResponse.operationId,
        processingTime,
        metadata: completedOperation.metadata,
      };
    } catch (error) {
      const processingTime = timer.end('Generation failed');

      logger.error('Generation job failed', {
        jobId: job.id,
        generationId: job.data.generationId,
        error: (error as Error).message,
        stack: (error as Error).stack,
        processingTime,
      });

      await this.updateGenerationStatus(
        job.data.generationId,
        'FAILED',
        0,
        (error as Error).message,
      );

      return {
        success: false,
        generationId: job.data.generationId,
        processingTime,
        error: (error as Error).message,
      };
    }
  }

  // -------------------------------------------------------------------
  // Domain-specific helpers
  // -------------------------------------------------------------------

  private buildVeoRequest(jobData: GenerationJobData): VeoGenerationRequest {
    return {
      userId: jobData.userId,
      prompt: jobData.prompt,
      mode: jobData.mode as any,
      duration: jobData.duration,
      fps: jobData.fps,
      resolution: jobData.resolution,
      backgroundMode: jobData.backgroundMode as any,
      referenceImageUrl: jobData.referenceImageUrl,
      useFastModel: jobData.useFastModel,
      requestId: jobData.generationId,
      clientMetadata: jobData.requestMetadata,
    };
  }

  private async pollForCompletionEnhanced(
    job: Job<GenerationJobData>,
    operationId: string,
    _estimatedTime: number,
  ) {
    return new Promise<any>((resolve, reject) => {
      let lastProgress = 20;

      pollingService.startPolling(operationId, {
        maxPolls: 360,
        initialInterval: 5000,
        maxInterval: 15000,
        backoffMultiplier: 1.05,

        onProgress: async (status: any) => {
          try {
            if (this.isShuttingDown) {
              pollingService.stopPolling(operationId);
              reject(new Error('Worker is shutting down'));
              return;
            }

            const pollingProgress = Math.min((status.progress || 0) * 0.65, 65);
            const currentProgress = Math.min(lastProgress + pollingProgress, 85);

            await this.updateJobProgress(
              job,
              currentProgress,
              this.getProgressMessage(status.status, status.progress || 0),
            );

            await this.updateGenerationStatus(
              job.data.generationId,
              status.status as any,
              currentProgress,
            );

            const pollingStats = pollingService.getPollingStatus(operationId);
            if (pollingStats && pollingStats.pollCount % 10 === 0) {
              logger.veoApi('Generation polling progress', {
                jobId: job.id,
                operationId,
                status: status.status,
                progress: currentProgress,
                pollCount: pollingStats.pollCount,
                estimatedTimeRemaining: status.estimatedTimeRemaining,
              });
            }
          } catch (error) {
            logger.error('Error updating progress during polling', {
              jobId: job.id,
              operationId,
              error: (error as Error).message,
            });
          }
        },

        onComplete: (status: any) => {
          logger.info('Veo 3 generation completed', {
            jobId: job.id,
            operationId,
            videoUrl: status.videoUrl,
            processingTime: status.metadata?.processingTime,
          });
          resolve(status);
        },

        onError: (error: Error) => {
          logger.error('Veo 3 generation failed during polling', {
            jobId: job.id,
            operationId,
            error: error.message,
          });
          reject(error);
        },
      });
    });
  }

  private getProgressMessage(status: VeoJobStatus, progress: number): string {
    switch (status) {
      case 'PENDING':
        return 'Preparing generation...';
      case 'QUEUED':
        return 'Waiting in Veo 3 queue...';
      case 'PROCESSING':
        if (progress < 30) return 'AI is analyzing your prompt...';
        if (progress < 60) return 'Generating video frames...';
        if (progress < 90) return 'Applying final touches...';
        return 'Almost ready...';
      case 'COMPLETED':
        return 'Generation completed!';
      case 'FAILED':
        return 'Generation failed';
      default:
        return 'Processing...';
    }
  }

  private generateFilename(jobData: GenerationJobData): string {
    const timestamp = Date.now();
    const mode = jobData.mode.toLowerCase();
    const duration = jobData.duration;
    const userId = jobData.userId.substring(0, 8);
    return `gen_${userId}_${mode}_${duration}s_${timestamp}.mp4`;
  }

  private async createMediaRecord(
    jobData: GenerationJobData,
    storagePath: string,
    filename: string,
  ) {
    try {
      const metadata = await storageService.getFileMetadata(storagePath);
      const publicUrl = storageService.getPublicUrl(storagePath);

      return await prisma.media.create({
        data: {
          userId: jobData.userId,
          filename,
          originalName: filename,
          mimeType: 'video/mp4',
          fileSize: metadata.size,
          storageType: config.storage.type.toUpperCase() as any,
          storagePath,
          publicUrl,
          duration: jobData.duration,
          width: jobData.mode === 'VERTICAL_FIRST' ? 1080 : 1920,
          height: jobData.mode === 'VERTICAL_FIRST' ? 1920 : 1080,
          fps: jobData.fps,
          codec: 'h264',
          hasAudio: false,
          hasSynthId: true,
          status: 'READY',
        },
      });
    } catch (error) {
      logger.error('Failed to create media record', {
        generationId: jobData.generationId,
        filename,
        error: (error as Error).message,
      });
      throw error;
    }
  }

  private async updateGenerationStatus(
    generationId: string,
    status: 'PENDING' | 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'CANCELLED',
    progress: number,
    errorMessage?: string,
  ): Promise<void> {
    try {
      const updateData: any = {
        status,
        progress: Math.round(progress),
        updatedAt: new Date(),
      };

      if (status === 'PROCESSING' && !(await this.hasStartTime(generationId))) {
        updateData.startedAt = new Date();
      }

      if (errorMessage) {
        updateData.errorMessage = errorMessage;
      }

      await prisma.generation.update({
        where: { id: generationId },
        data: updateData,
      });
    } catch (error) {
      logger.error('Failed to update generation status', {
        generationId,
        status,
        error: (error as Error).message,
      });
    }
  }

  private async updateGenerationOperationId(
    generationId: string,
    operationId: string,
  ): Promise<void> {
    try {
      await prisma.generation.update({
        where: { id: generationId },
        data: { veoOperationId: operationId, updatedAt: new Date() },
      });
    } catch (error) {
      logger.error('Failed to update operation ID', {
        generationId,
        operationId,
        error: (error as Error).message,
      });
    }
  }

  private async updateGenerationCompleted(
    generationId: string,
    mediaId: string,
    estimatedCost: number,
  ): Promise<void> {
    try {
      await prisma.generation.update({
        where: { id: generationId },
        data: {
          status: 'COMPLETED',
          progress: 100,
          outputMediaId: mediaId,
          actualCost: estimatedCost,
          completedAt: new Date(),
          updatedAt: new Date(),
        },
      });
    } catch (error) {
      logger.error('Failed to update generation completion', {
        generationId,
        mediaId,
        error: (error as Error).message,
      });
    }
  }

  private async hasStartTime(generationId: string): Promise<boolean> {
    try {
      const generation = await prisma.generation.findUnique({
        where: { id: generationId },
        select: { startedAt: true },
      });
      return !!generation?.startedAt;
    } catch {
      return false;
    }
  }
}

export const generationWorker = new GenerationWorker();
export { GenerationWorker };
