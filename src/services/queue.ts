import { config } from '../config.js';
import { processJob } from './generation-service.js';

/**
 * In-process generation queue. Jobs are durable rows in Postgres; this queue
 * only decides when they run, so a restart loses nothing (the startup sweep
 * picks up anything that was in flight).
 */
export interface JobOptions {
  /** Character reference stills the user picked for this generation. */
  referenceIds?: string[];
}

class GenerationQueue {
  private pending: Array<{ jobId: string; options: JobOptions }> = [];
  private active = 0;

  constructor(private readonly concurrency: number = config.GENERATION_CONCURRENCY) {}

  enqueue(jobId: string, options: JobOptions = {}) {
    if (this.pending.some((p) => p.jobId === jobId)) return;
    this.pending.push({ jobId, options });
    void this.pump();
  }

  get depth() {
    return { pending: this.pending.length, active: this.active };
  }

  private async pump() {
    while (this.active < this.concurrency && this.pending.length > 0) {
      const { jobId, options } = this.pending.shift()!;
      this.active += 1;
      void processJob(jobId, options)
        .catch((err) => console.error('job crashed', jobId, err))
        .finally(() => {
          this.active -= 1;
          void this.pump();
        });
    }
  }
}

export const queue = new GenerationQueue();
