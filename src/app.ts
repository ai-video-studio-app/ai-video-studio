import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import { config } from './config.js';
import { ApiError } from './errors.js';
import { authRouter } from './routes/auth.js';
import { creditsRouter } from './routes/credits.js';
import { jobsRouter } from './routes/jobs.js';
import { projectsRouter } from './routes/projects.js';
import { scenesRouter } from './routes/scenes.js';
import { configuredProviderNames, providerNames } from './providers/index.js';
import { enhancer } from './services/prompt-enhancer.js';

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // CORS: the Flutter app is served from another origin in development and
  // from the host in production. The API is token-authenticated, never cookie
  // based, so a permissive origin does not expose a user's session.
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', config.CORS_ORIGIN);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      provider: config.VIDEO_PROVIDER,
      providers: providerNames(),
      providersReady: configuredProviderNames(),
      // Which prompt enhancer is actually running, so the live service can be
      // checked from outside without reading logs.
      promptEnhancer: enhancer.name,
      sceneCostCredits: config.SCENE_COST_CREDITS,
    });
  });

  // Optional: serve a built Flutter web bundle from the same origin, so the
  // whole app can be opened at one URL without any CORS or proxy in front.
  if (config.WEB_APP_DIR && existsSync(join(config.WEB_APP_DIR, 'index.html'))) {
    app.use('/', express.static(config.WEB_APP_DIR));
  }

  app.use('/api/auth', authRouter);
  app.use('/api', projectsRouter);
  app.use('/api', scenesRouter);
  app.use('/api', jobsRouter);
  app.use('/api', creditsRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'no such route' } });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'request body is not valid',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
      return;
    }
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    const message = err instanceof Error ? err.message : 'unexpected error';
    console.error('unhandled error', err);
    res.status(500).json({ error: { code: 'INTERNAL', message } });
  });

  return app;
}
