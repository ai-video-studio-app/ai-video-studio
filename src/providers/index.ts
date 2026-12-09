import { config } from '../config.js';
import { MockVideoProvider } from './mock.js';
import type { VideoGenerationProvider } from './types.js';

/**
 * Provider registry. Phase 4 adds real engines here (veo, kling, runway, pika)
 * behind the same VideoGenerationProvider interface; nothing else in the app
 * changes when that happens.
 */
const registry = new Map<string, () => VideoGenerationProvider>([
  ['mock', () => new MockVideoProvider()],
]);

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
