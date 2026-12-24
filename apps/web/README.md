# apps/web

Next.js dashboard. It is not deployed. Local setup, from the repo root:

    supabase start                              # needs OrbStack (or Docker)
    pnpm --filter @job-radar/web seed-dev       # fictional users and jobs, writes apps/web/.env.local
    pnpm --filter @job-radar/web dev            # http://localhost:3000, sign-in mail lands on http://127.0.0.1:54324

## How writes work

Signed-in users can update only `status` and `notes` on their own matches. Profile and criteria are written by database functions that
accept only a payload this server validated and signed (`WEB_WRITE_SECRET`, the same value as in `private.app_secrets`). Limits per user
per day: 5 resume reads, 1 change that re-grades jobs.

Without `ANTHROPIC_API_KEY` the app still runs: roles are typed in by hand and new categories can't be added.

## Sign-up

There is no open sign-up. `create-invite <email> --url=<web app>` prints a single-use link that expires in 7 days; the `user-cap`
command shows or sets the most users allowed. The Supabase "before user created" hook (`supabase/config.jsonc`) rejects any
address without its invite. A new user's first matches are queued when they finish onboarding; locally, run
`pnpm --filter @job-radar/worker exec tsx src/local-worker.ts watch` to grade them.

## Before deploying

1. Apply migrations 0023 to 0025, and insert the `web_write` secret into `private.app_secrets`.
2. Only then merge to main: the worker reads columns those migrations add.
3. Turn on the sign-up hook before allowing sign-ups, and keep email confirmation on.
