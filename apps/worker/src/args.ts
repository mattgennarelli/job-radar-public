/** CLI argument check: `cmd --flag --opt=value ...` only. Anything else (a bare word, `-x`, `--opt value`, `--opt=`, an unknown name, a value on a boolean flag) is rejected before any work starts. */
export const CLI_FLAGS = new Set(["apply", "batch", "category-only", "confirm", "confirm-large", "derive-tags", "dry-run", "force", "force-egress", "full-sweep", "include-paused", "no-backfill", "no-email", "no-prefilter", "only-with-pay", "print", "seed-rules", "supabase-auth", "sync", "trace", "undelivered", "write"]);
export const CLI_OPTS = new Set(["backfill-max-cost", "cap-usd-per-day", "category", "concurrency", "criteria", "days", "limit", "max-cost", "message", "now", "old-sig", "old-version", "only", "place", "resume", "resume-batch", "since-hours", "source", "sources", "subject", "thresholds", "url", "user", "verify-cap", "what-if-enable"]);

/** The commands that implement --dry-run: no model calls, nothing written to the database or a Sheet. Any other command rejects the flag, so it can never be silently ignored. */
export const DRY_RUN_COMMANDS = new Set(["daily", "deliver", "extract", "ingest", "reclassify-seniority", "sheet-sync"]);

export function checkArgs(args: readonly string[], known = { flags: CLI_FLAGS, opts: CLI_OPTS }): string[] {
  const errors: string[] = [];
  const [cmd, ...rest] = args;
  if (cmd !== undefined && !/^[a-z][a-z0-9-]*$/.test(cmd)) errors.push(`"${cmd}": the first argument must be a command name`);
  // the one command that takes a bare word: create-invite <email>
  for (const a of cmd === "create-invite" && rest[0]?.includes("@") && !rest[0].startsWith("-") ? rest.slice(1) : rest) {
    const m = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/s.exec(a);
    if (!m) { errors.push(`"${a}": malformed; use --flag or --option=value (no spaces around =, no single dash)`); continue; }
    const [, name, value] = m as unknown as [string, string, string | undefined];
    if (value === undefined) {
      if (known.opts.has(name)) errors.push(`--${name} needs a value: --${name}=...`);
      else if (!known.flags.has(name)) errors.push(`--${name}: unknown flag`);
    } else {
      if (known.flags.has(name)) errors.push(`--${name} takes no value`);
      else if (!known.opts.has(name)) errors.push(`--${name}: unknown option`);
      else if (value.trim() === "") errors.push(`--${name}= is empty`);
    }
  }
  if (cmd !== undefined && rest.includes("--dry-run") && !DRY_RUN_COMMANDS.has(cmd)) errors.push(`--dry-run: "${cmd}" has no dry run, so nothing was done`);
  return errors;
}
