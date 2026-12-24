/** Invite-only sign-up: the operator makes a single-use link for one address. The database keeps only a hash of the code. */
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { Mailer } from "./mailer.js";

export const INVITE_DAYS = 7;

export async function createInvite(pool: pg.Pool, email: string, baseUrl: string): Promise<{ link: string; users: number; max: number; expires: Date }> {
  const mail = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new Error(`"${email}" is not an email address`);
  const base = new URL(baseUrl);                                   // throws on a bad --url
  if ((await pool.query("select 1 from users where lower(email)=$1 and status<>'deleted'", [mail])).rowCount) throw new Error(`${mail} already has an account; they sign in at ${new URL("/login", base)}`);
  const { users, max } = await userCap(pool);
  if (users >= max) throw new Error(`user limit reached (${users} of ${max}); raise it with  user-cap --limit=N`);
  const code = randomBytes(24).toString("base64url");
  await pool.query("delete from invites where lower(email)=$1 and used_at is null", [mail]);      // a new link replaces the old one
  const r = await pool.query<{ expires_at: Date }>(`insert into invites (email, code_hash, expires_at) values ($1,$2, now() + interval '${INVITE_DAYS} days') returning expires_at`, [mail, createHash("sha256").update(code).digest("hex")]);
  const link = new URL("/join", base);
  link.searchParams.set("code", code);
  return { link: link.toString(), users, max, expires: r.rows[0]!.expires_at };
}

/** Emails the link to the invited address, and only to it. */
export async function sendInvite(mailer: Mailer, o: { from: string; to: string; link: string; expires: Date }): Promise<{ id: string }> {
  const until = o.expires.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "America/New_York" });
  const privacy = new URL("/privacy", o.link).toString();
  const lines = ["You've been invited to Job Radar, a daily job search that checks each posting's requirements against your resume.", `This link works once, only for this address, and expires on ${until}.`, "If you weren't expecting this, ignore it."];
  return mailer.send({
    from: o.from, to: o.to.trim().toLowerCase(), subject: "Your Job Radar invite",
    text: `${lines[0]}\n\nSet up your account: ${o.link}\n\n${lines[1]} ${lines[2]}\n\nPrivacy: ${privacy}\n`,
    html: `<div style="font-family:-apple-system,Arial,sans-serif;max-width:480px"><h2>Your Job Radar invite</h2><p>${lines[0]}</p><p><a href="${o.link}">Set up your account</a></p><p>${lines[1]} ${lines[2]}</p><p><a href="${privacy}">Privacy</a></p></div>`,
  });
}

export async function userCap(pool: pg.Pool, limit?: number): Promise<{ users: number; max: number }> {
  if (limit != null) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a whole number of at least 1");
    await pool.query("insert into private.settings (name, value) values ('max_users', $1) on conflict (name) do update set value = excluded.value", [String(limit)]);
  }
  const r = await pool.query<{ users: number; max: number }>("select (select count(*)::int from users where status<>'deleted') users, coalesce((select value::int from private.settings where name='max_users'), 10) max");
  return r.rows[0]!;
}
