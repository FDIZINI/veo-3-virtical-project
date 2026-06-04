'use client';

import { VideoPreview } from '@/components/VideoPreview';
import { apiClient } from '@/lib/api/client';

type Props = {
  videoUrl: string;
  mode: 'VERTICAL' | 'HORIZONTAL';
  jobId: string;
};

export function VideoPreviewWithExport({ videoUrl, mode, jobId }: Props) {
  const handleExport = async (exportType: string, options?: any) => {
    try {
      const response = await apiClient.post(`/generate/${jobId}/export`, {
        exportType,
        ...options,
      });
      const result = response.data;
      // Optional UX hook; replace with a toast if desired
      // eslint-disable-next-line no-alert
      alert(`Export started! Job ID: ${result.id}`);
    } catch (error: any) {
      console.error('Export failed:', error);
      // eslint-disable-next-line no-alert
      alert(error?.message || 'Export failed. Please try again.');
    }
  };

  return (
    <VideoPreview
      videoUrl={videoUrl}
      mode={mode}
      jobId={jobId}
      onExport={handleExport}
    />
  );
}


