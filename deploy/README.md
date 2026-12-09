# Deploying the API + web build together

The app needs a long-running Node process, not a serverless function: generation
runs in an in-process queue (`src/services/queue.ts`) that picks durable job rows
up from Supabase and finishes them. A host that freezes the process between
requests would leave jobs stuck at "queued". So the target is a container host
with a persistent process.

## Target: Render free web service (Docker)

What Render's free plan gives: one web service, 750 instance hours per month,
spins down after 15 minutes without traffic and takes about 1 minute to spin
back up (their docs: https://render.com/docs/free).

What signup asks for: an email address (GitHub or Google sign-in also work).
Render's docs treat a payment method as optional on the free plan, but their
support has confirmed that Render sometimes asks for a card for verification
even on free services. If it asks, stop: we do not put a card on this.

## Steps

1. `deploy/prepare-web.sh` — copies the Flutter web build into `./web`
   (the image serves it through `WEB_APP_DIR`, so the app and the API share one
   origin and the app talks to whatever host served it).
2. Push this repo somewhere Render can read:
   - a public Git URL works without connecting an account (nothing secret may be
     in the repo: `.env` stays out, secrets go in Render's environment), or
   - connect a GitHub account and use a private repo.
3. Render dashboard -> New -> Blueprint -> point at the repo (`deploy/render.yaml`),
   or New -> Web Service -> Docker -> `deploy/Dockerfile`.
4. Fill the three secrets by hand in the dashboard: `SUPABASE_URL`,
   `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`. Never commit them.
5. Health check is `/healthz`; the public URL is `https://<service>.onrender.com`.

## Why not the obvious alternatives

- Vercel / Netlify / Cloudflare Pages: free and no card, but functions are
  request-scoped; the generation queue would not run.
- Koyeb: requires a credit card (a $29 pre-authorization hold) even for the free
  instance.
- Hugging Face Spaces: Docker Spaces now need a paid plan.
- Fly.io / Railway: card required.
