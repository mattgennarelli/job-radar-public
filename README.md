# Job Radar

**A daily job search that reads employers' own career sites, checks every requirement against your resume, and shows its evidence.**

The daily pipeline runs for invited users. **The web app is live for invited users.**

## The app and the email

The screenshots use fictional people and companies.

<p>
  <img src="apps/web/public/screenshots/matches-desktop.png" alt="Match list with one match opened to show the resume lines behind each requirement" height="260">
  <img src="apps/web/public/screenshots/matches-mobile.png" alt="The match list on a phone" height="260">
  <img src="apps/web/public/screenshots/digest-email.png" alt="The daily email digest" height="260">
</p>

```mermaid
flowchart LR
  S[Career sites<br/>+ aggregator] --> E[Extract<br/>facts] --> M[Match + verify<br/>per user]
  M --> D[Email digest]
  M <--> G[Google Sheet]
  M <--> W[Web app]
```

TypeScript, pnpm monorepo, Supabase (Postgres), Next.js, the Claude API.

## Three design decisions

1. **The database enforces access, not the web app.** A signed-in browser can read its own rows and write only `status` and `notes` on its matches; row-level security and column grants make that so. Profile and criteria are saved through database functions that accept only a payload the server validated and signed. The web app never holds the service-role key. Tests list every grant and check the browser bundle for secrets.
2. **The model grades, code checks.** Hard filters (location, level, pay floor, years of experience) run before the matching model sees a job. The model marks each requirement met, partly or missing, and "met" or "partly" must cite a line that exists in the resume. Without one it is downgraded to "not shown", and the quoted text comes from the resume, not from the model.
3. **Sheet edits and web edits don't overwrite each other blindly.** Status and notes can be changed in the Google Sheet or the web app. The database remembers what the Sheet held at the last sync, so the sync can tell which side changed.

Also: an egress guard that stops non-essential database work near the free-tier limit ([docs/EGRESS.md](docs/EGRESS.md)), a cost ledger with a daily spend cap, and invite-only sign-up enforced by a Supabase auth hook.

## What it does

- **Ingest** from Greenhouse, Lever, Ashby, Workday, Oracle, SuccessFactors, Phenom, Paylocity and the Adzuna API.
- **Pre-filter and extraction:** titles and places nobody wants are skipped; Claude extracts structured facts from the rest (batch API), validated with Zod.
- **Matching:** per-user hard filters and category matching by tags, with optional Voyage embeddings.
- **Delivery:** one email digest per user per local day, plus an optional Google Sheet tracker.
- **Web app** (`apps/web`): invite sign-up and magic-link sign-in; resume upload with a review step; search criteria in plain English; matches with the evidence behind them; a status and notes tracker. Editing your profile never hides jobs; they are listed as "being re-checked" until graded again. Row-level security keeps signed-in users to their own data.

## Limitations

- Grades are model judgments. There is no labeled accuracy evaluation in this repository.
- CI runs the core and web tests, typecheck and a bundle check. The database and worker tests need Postgres 17, and the two-user isolation tests need a local Supabase; those are run by hand and skipped in CI.
- Built for a small invited group: sign-up stops at 10 users unless the operator raises the cap.
- Without an Anthropic API key the web app cannot read an uploaded resume or add a new category.
- Only jobs from the listed sources are found.

## Layout

- `packages/core`: schemas, fetchers, filters, ranking and rendering (pure functions, tested)
- `apps/worker`: the pipeline and command-line tools
- `apps/web`: the dashboard (see its README for local setup)
- `supabase`: migrations, row-level-security tests, edge functions
- `data`: source lists, metro areas, test fixtures, and **fictional** example users in `data/seeds`

The schedules and deployment settings of the running instance are not part of the public repository.

## Develop

Needs Node 20+, pnpm and Postgres 17 with pgvector.

```bash
pnpm install
```

```bash
pnpm test
```

```bash
pnpm typecheck
```

```bash
pnpm db:test
```

Copy `.env.example` to `.env` for anything that talks to a real service. Setup commands read real users from `private/seeds/`
(gitignored; same format as `data/seeds`) or from `JOB_RADAR_SEEDS_DIR`. Scheduled jobs read users from the database only.

The Adzuna aggregator needs a commercial agreement before anyone is charged for results from it.

## License

MIT. See [LICENSE](LICENSE).
