import { Job } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import { ffmpegService } from '@/services/ffmpeg.service';
import { storageService } from '@/services/storage.service';
import { logger, Timer } from '@/utils/logger';
import { config } from '@/config';
import path from 'path';
import { BaseWorker } from './base-worker';
import type { ExportJobData, ExportJobResult } from '@/types/queue.types';

/**
 * Export Worker - Processes video export jobs in background
 *
 * Extends BaseWorker which provides: Redis connection setup, standard
 * event handlers, graceful shutdown, and updateJobProgress helper.
 */

const prisma = new PrismaClient();

class ExportWorker extends BaseWorker<ExportJobData, ExportJobResult> {
  constructor() {
    super('export-queue', config.queue.export.concurrency, {
      removeOnComplete: 20,
      removeOnFail: 50,
    });
  }

  /**
   * Process a single export job
   */
  protected async processJob(job: Job<ExportJobData>): Promise<ExportJobResult> {
    const timer = new Timer('export-job', {
      jobId: job.id,
      exportJobId: job.data.exportJobId,
      exportType: job.data.exportType,
    });

    logger.info('Starting export job', {
      jobId: job.id,
      exportJobId: job.data.exportJobId,
      exportType: job.data.exportType,
      resolution: job.data.resolution,
    });

    try {
      await this.updateJobProgress(job, 5, 'Preparing export...');
      await this.updateExportStatus(job.data.exportJobId, 'PROCESSING', 5);

      await this.updateJobProgress(job, 10, 'Retrieving source video...');
      const sourceMedia = await this.getSourceMedia(job.data.sourceMediaId);

      await this.updateJobProgress(job, 20, 'Downloading source video...');
      const tempInputPath = await this.downloadSourceVideo(sourceMedia);

      const outputFilename = this.generateOutputFilename(job.data);
      const tempOutputPath = path.join(config.storage.localPath, 'temp', outputFilename);

      await this.updateJobProgress(job, 30, 'Processing video...');
      const processingResult = await ffmpegService.processVideo({
        inputPath: tempInputPath,
        outputPath: tempOutputPath,
        exportType: job.data.exportType,
        resolution: job.data.resolution,
        fps: job.data.fps,
        crf: job.data.crf,
        preset: job.data.preset,
        cropX: job.data.cropX,
        cropY: job.data.cropY,
      });

      if (!processingResult.success) {
        throw new Error(`Video processing failed: ${processingResult.error}`);
      }

      await this.updateJobProgress(job, 80, 'Uploading processed video...');
      const uploadResult = await storageService.uploadFile(
        tempOutputPath,
        outputFilename,
        'video/mp4',
      );

      await this.updateJobProgress(job, 90, 'Generating thumbnail...');
      const thumbnailPath = await this.generateThumbnail(tempOutputPath, outputFilename);

      await this.updateJobProgress(job, 95, 'Finalizing export...');
      const exportedMedia = await this.createExportedMediaRecord(
        job.data,
        uploadResult,
        processingResult,
        thumbnailPath,
      );

      await this.updateJobProgress(job, 100, 'Export completed!');
      await this.updateExportCompleted(job.data.exportJobId, exportedMedia.id, processingResult);

      await this.cleanupTempFiles([tempInputPath, tempOutputPath]);

      const processingTime = timer.end('Export completed successfully');

      logger.info('Export job completed', {
        jobId: job.id,
        exportJobId: job.data.exportJobId,
        outputMediaId: exportedMedia.id,
        processingTime,
        ffmpegCommand: processingResult.command,
      });

      return {
        success: true,
        exportJobId: job.data.exportJobId,
        outputMediaId: exportedMedia.id,
        processingTime,
        ffmpegCommand: processingResult.command,
        metadata: {
          originalResolution: processingResult.videoInfo
            ? `${processingResult.videoInfo.width}x${processingResult.videoInfo.height}`
            : 'unknown',
          exportType: job.data.exportType,
          platform: job.data.platform,
        },
      };
    } catch (error) {
      const processingTime = timer.end('Export failed');

      logger.error('Export job failed', {
        jobId: job.id,
        exportJobId: job.data.exportJobId,
        error: (error as Error).message,
        stack: (error as Error).stack,
        processingTime,
      });

      await this.updateExportStatus(
        job.data.exportJobId,
        'FAILED',
        0,
        (error as Error).message,
      );

      return {
        success: false,
        exportJobId: job.data.exportJobId,
        processingTime,
        error: (error as Error).message,
      };
    }
  }

  // -------------------------------------------------------------------
  // Domain-specific helpers
  // -------------------------------------------------------------------

  private async getSourceMedia(mediaId: string) {
    const media = await prisma.media.findUnique({ where: { id: mediaId } });
    if (!media) throw new Error(`Source media not found: ${mediaId}`);
    if (media.status !== 'READY') throw new Error(`Source media not ready: ${media.status}`);
    return media;
  }

  private async downloadSourceVideo(media: any): Promise<string> {
    const tempPath = path.join(
      config.storage.localPath,
      'temp',
      `source_${Date.now()}_${media.filename}`,
    );

    try {
      const videoBuffer = await storageService.downloadFile(media.storagePath);
      await require('fs/promises').writeFile(tempPath, videoBuffer);

      logger.ffmpeg('Source video downloaded', {
        mediaId: media.id,
        tempPath,
        size: videoBuffer.length,
      });

      return tempPath;
    } catch (error) {
      logger.error('Failed to download source video', {
        mediaId: media.id,
        storagePath: media.storagePath,
        error: (error as Error).message,
      });
      throw error;
    }
  }

  private generateOutputFilename(jobData: ExportJobData): string {
    const timestamp = Date.now();
    const exportType = jobData.exportType.toLowerCase();
    const resolution = jobData.resolution.replace('x', '_');
    const platform = jobData.platform ? `_${jobData.platform.toLowerCase()}` : '';
    return `export_${exportType}_${resolution}${platform}_${timestamp}.mp4`;
  }

  private async generateThumbnail(
    videoPath: string,
    baseFilename: string,
  ): Promise<string | null> {
    try {
      const thumbnailFilename = baseFilename.replace('.mp4', '_thumb.jpg');
      const thumbnailPath = path.join(config.storage.localPath, 'temp', thumbnailFilename);

      const result = await ffmpegService.generateThumbnail(videoPath, thumbnailPath, {
        timeOffset: '00:00:01',
        width: 320,
        height: 180,
        quality: 2,
      });

      if (result.success) {
        const uploadResult = await storageService.uploadFile(
          thumbnailPath,
          thumbnailFilename,
          'image/jpeg',
        );
        await require('fs/promises').unlink(thumbnailPath);
        return uploadResult.publicUrl || null;
      }

      return null;
    } catch (error) {
      logger.warn('Thumbnail generation failed', {
        videoPath,
        error: (error as Error).message,
      });
      return null;
    }
  }

  private async createExportedMediaRecord(
    jobData: ExportJobData,
    uploadResult: any,
    processingResult: any,
    thumbnailUrl: string | null,
  ) {
    try {
      return await prisma.media.create({
        data: {
          userId: jobData.userId,
          filename: uploadResult.filename,
          originalName: `${jobData.exportType}_export.mp4`,
          mimeType: 'video/mp4',
          fileSize: uploadResult.size,
          storageType: config.storage.type.toUpperCase() as any,
          storagePath: uploadResult.path,
          publicUrl: uploadResult.publicUrl,
          thumbnailUrl,
          duration: processingResult.videoInfo?.duration,
          width: processingResult.videoInfo?.width,
          height: processingResult.videoInfo?.height,
          fps: processingResult.videoInfo?.fps,
          codec: processingResult.videoInfo?.codec,
          hasAudio: processingResult.videoInfo?.hasAudio,
          status: 'READY',
        },
      });
    } catch (error) {
      logger.error('Failed to create exported media record', {
        exportJobId: jobData.exportJobId,
        error: (error as Error).message,
      });
      throw error;
    }
  }

  private async updateExportStatus(
    exportJobId: string,
    status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED',
    progress: number,
    errorMessage?: string,
  ): Promise<void> {
    try {
      const updateData: any = {
        status,
        progress: Math.round(progress),
        updatedAt: new Date(),
      };

      if (status === 'PROCESSING') updateData.startedAt = new Date();
      if (status === 'COMPLETED' || status === 'FAILED') updateData.completedAt = new Date();
      if (errorMessage) updateData.errorMessage = errorMessage;

      await prisma.job.update({ where: { id: exportJobId }, data: updateData });
    } catch (error) {
      logger.error('Failed to update export status', {
        exportJobId,
        status,
        error: (error as Error).message,
      });
    }
  }

  private async updateExportCompleted(
    exportJobId: string,
    outputMediaId: string,
    processingResult: any,
  ): Promise<void> {
    try {
      await prisma.job.update({
        where: { id: exportJobId },
        data: {
          status: 'COMPLETED',
          progress: 100,
          outputFile: processingResult.outputPath,
          metadata: {
            ...(
              await prisma.job.findUnique({
                where: { id: exportJobId },
                select: { metadata: true },
              })
            )?.metadata,
            ffmpegCommand: processingResult.command,
            processingTime: processingResult.processingTime,
            outputVideoInfo: processingResult.videoInfo,
            completedAt: new Date().toISOString(),
          },
          completedAt: new Date(),
          updatedAt: new Date(),
        },
      });
    } catch (error) {
      logger.error('Failed to update export completion', {
        exportJobId,
        outputMediaId,
        error: (error as Error).message,
      });
    }
  }

  private async cleanupTempFiles(filePaths: string[]): Promise<void> {
    for (const filePath of filePaths) {
      try {
        await require('fs/promises').unlink(filePath);
        logger.debug('Temp file cleaned up', { filePath });
      } catch (error) {
        logger.warn('Failed to cleanup temp file', {
          filePath,
          error: (error as Error).message,
        });
      }
    }
  }
}

export const exportWorker = new ExportWorker();
export { ExportWorker };
