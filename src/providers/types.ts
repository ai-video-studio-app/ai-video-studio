export type AspectRatio = '9:16' | '16:9';
export type DurationSec = 5 | 10;
export const ASPECT_RATIOS: AspectRatio[] = ['9:16', '16:9'];
export const DURATIONS: DurationSec[] = [5, 10];

/** A character reference still, downloaded next to the generation job. */
export interface ReferenceImage {
  id: string;
  label: string;
  storagePath: string;
  mimeType: string;
  /** Local copy the provider can read; set by the generation service. */
  localPath?: string;
}

export interface VideoGenerationRequest {
  /** The enhanced English production prompt. */
  prompt: string;
  aspectRatio: AspectRatio;
  durationSec: DurationSec;
  /** Character reference stills, in priority order. */
  referenceImages: ReferenceImage[];
  /** Stable seed so a retry of the same job looks the same. */
  seed: number;
  /** Extra production notes the enhancer produced (used for overlays/logging). */
  metadata?: Record<string, unknown>;
}

export interface VideoGenerationResult {
  /** Absolute path of the encoded file on disk; the service uploads it. */
  filePath: string;
  mimeType: string;
  durationSec: number;
  width: number;
  height: number;
  providerJobRef: string;
  /** Removes the temp file once the upload finished. */
  cleanup: () => Promise<void>;
}

/**
 * The single interface every video engine plugs into.
 * Phase 1 ships MockVideoProvider; Phase 4 adds Veo/Kling/Runway/Pika by
 * implementing this same contract and registering it in providers/index.ts.
 */
export interface VideoGenerationProvider {
  readonly name: string;
  readonly supportsReferenceImages: boolean;
  generate(request: VideoGenerationRequest): Promise<VideoGenerationResult>;
}
