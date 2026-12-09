import { createApp } from './app.js';
import { config } from './config.js';
import { sweepStaleJobs } from './services/generation-service.js';
import { enhancer } from './services/prompt-enhancer.js';

const app = createApp();

const server = app.listen(config.PORT, () => {
  console.log(
    `ai-video-studio api listening on :${config.PORT} (provider=${config.VIDEO_PROVIDER}, enhancer=${enhancer.name})`,
  );
});

// Startup sweep: restore anything that was left in flight by a restart.
sweepStaleJobs()
  .then((r) => console.log(`startup sweep: failed=${r.failed} repaired=${r.repaired}`))
  .catch((err) => console.error('startup sweep failed', err));

const shutdown = (signal: string) => {
  console.log(`${signal} received, closing http server`);
  server.close(() => process.exit(0));
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
