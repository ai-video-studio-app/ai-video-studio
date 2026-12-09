import { config } from '../config.js';
import { FalVideoProvider } from './fal.js';
import { HuggingFaceVideoProvider } from './huggingface.js';
import { MockVideoProvider } from './mock.js';
import { ReplicateVideoProvider } from './replicate.js';
import type { VideoGenerationProvider } from './types.js';

/**
 * Provider registry. Every engine implements the same VideoGenerationProvider
 * interface, so switching engines is one environment variable
 * (VIDEO_PROVIDER) and nothing else in the app changes.
 *
 * mock         - the local encoder; always available, no key, no cost.
 * fal          - fal.ai queue (Kling, Veo, Hailuo...). Needs FAL_KEY.
 * replicate    - Replicate predictions. Needs REPLICATE_API_TOKEN.
 * huggingface  - Hugging Face Inference API. Needs HF_TOKEN.
 */
const registry = new Map<string, () => VideoGenerationProvider>([
  ['mock', () => new MockVideoProvider()],
  ['fal', () => new FalVideoProvider()],
  ['replicate', () => new ReplicateVideoProvider()],
  ['huggingface', () => new HuggingFaceVideoProvider()],
]);

/** Whether an engine has what it needs to run, without calling it. */
export function isConfigured(name: string): boolean {
  switch (name) {
    case 'mock':
      return true;
    case 'fal':
      return Boolean(config.FAL_KEY);
    case 'replicate':
      return Boolean(config.REPLICATE_API_TOKEN);
    case 'huggingface':
      return Boolean(config.HF_TOKEN);
    default:
      return false;
  }
}

export function getProvider(name: string = config.VIDEO_PROVIDER): VideoGenerationProvider {
  const factory = registry.get(name);
  if (!factory) {
    throw new Error(`unknown video provider "${name}"; available: ${[...registry.keys()].join(', ')}`);
  }
  return factory();
}

export function providerNames(): string[] {
  return [...registry.keys()];
}

/** The engines that can actually run with the current environment. */
export function configuredProviderNames(): string[] {
  return [...registry.keys()].filter(isConfigured);
}
