import { VideoJobRecord } from '../types/architecture.ts';

export interface HiggsfieldProviderStatus {
  enabled: boolean;
  status: 'configured' | 'disabled';
  provider: 'higgsfield';
  credentialSource: 'server_env_HIGGSFIELD_API_KEY';
  endpointContract: string;
  note: string;
}

export interface HiggsfieldVideoJobRequest {
  projectId: string;
  revisionId: string;
  prompt: string;
  sourceImageUrl?: string;
  durationSec: 4 | 6 | 8;
  aspectRatio: '16:9' | '9:16' | '1:1';
  cameraMotion: 'slow_dolly_in' | 'orbit_right' | 'aerial_reveal' | 'static_subtle';
}

export interface HiggsfieldAdapterInterface {
  getStatus(): HiggsfieldProviderStatus;
  submitVideoJob(req: HiggsfieldVideoJobRequest): Promise<VideoJobRecord>;
}

/**
 * Optional Higgsfield video generation adapter.
 * Credentials are read strictly from server-side environment (`HIGGSFIELD_API_KEY`).
 * When credentials are absent, this adapter reports `disabled` and never fabricates
 * a video or simulates a successful API response.
 */
export function createHiggsfieldAdapter(apiKey?: string): HiggsfieldAdapterInterface {
  const configured = Boolean(apiKey && apiKey.trim().length > 0);
  return {
    getStatus(): HiggsfieldProviderStatus {
      return {
        enabled: configured,
        status: configured ? 'configured' : 'disabled',
        provider: 'higgsfield',
        credentialSource: 'server_env_HIGGSFIELD_API_KEY',
        endpointContract: 'POST /api/video/jobs',
        note: configured
          ? 'Higgsfield server credentials are configured. External video dispatch adapter is active.'
          : 'Disabled — HIGGSFIELD_API_KEY is not configured in the server environment. No fake videos will be generated.',
      };
    },

    async submitVideoJob(req: HiggsfieldVideoJobRequest): Promise<VideoJobRecord> {
      const now = new Date().toISOString();
      if (!configured) {
        throw new Error(
          'Higgsfield video generation is disabled because HIGGSFIELD_API_KEY is not configured on the server.',
        );
      }
      // Honest contract: returns explicit unimplemented upstream error rather than fabricating a fake video
      return {
        id: `vid-${Date.now().toString(36)}`,
        projectId: req.projectId,
        revisionId: req.revisionId,
        provider: 'higgsfield',
        prompt: req.prompt,
        durationSec: req.durationSec,
        aspectRatio: req.aspectRatio,
        status: 'failed',
        errorMessage: 'External Higgsfield API dispatch transport is awaiting live account endpoint configuration.',
        createdAt: now,
      };
    },
  };
}
