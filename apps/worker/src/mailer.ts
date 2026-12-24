import { createHmac } from "node:crypto";
import nodemailer from "nodemailer";
import { mkdirSync, writeFileSync } from "node:fs";

export interface OutgoingEmail { from: string; to: string; subject: string; html: string; text: string; headers?: Record<string, string> }
export interface Mailer { send(msg: OutgoingEmail): Promise<{ id: string }> }

/** Resend (transactional). https://resend.com/docs/api-reference/emails/send-email */
export function resendMailer(apiKey: string, fetchImpl: typeof fetch = fetch): Mailer {
  return {
    async send(msg) {
      const res = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: msg.from, to: [msg.to], subject: msg.subject, html: msg.html, text: msg.text, headers: msg.headers }),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (!res.ok || !body.id) throw new Error(`Resend ${res.status}: ${body.message ?? "no id returned"}`);
      return { id: body.id };
    },
  };
}

/** Gmail SMTP (app password). `transport` is injectable so tests never open a connection. */
export function smtpMailer(o: { user: string; appPassword: string; host?: string; port?: number; transport?: nodemailer.Transporter }): Mailer {
  const transport = o.transport ?? nodemailer.createTransport({ host: o.host ?? "smtp.gmail.com", port: o.port ?? 465, secure: (o.port ?? 465) === 465, auth: { user: o.user, pass: o.appPassword } });
  return {
    async send(msg) {
      const info = await transport.sendMail({ from: msg.from, to: msg.to, subject: msg.subject, html: msg.html, text: msg.text, headers: msg.headers });
      if (!info.messageId) throw new Error("SMTP accepted the message but returned no message id");
      return { id: String(info.messageId) };
    },
  };
}

/** Provider flag: MAIL_PROVIDER=smtp (default, Gmail) | resend. Returns null when the chosen provider isn't configured. */
/** `||`, not `??`: a workflow passes an unset repository variable as an empty string. */
export function mailerFromEnv(env: Record<string, string | undefined>): { mailer: Mailer | null; provider: "smtp" | "resend"; from: string } {
  const provider = (env.MAIL_PROVIDER ?? "smtp") === "resend" ? "resend" : "smtp";
  if (provider === "resend") return { provider, mailer: env.RESEND_API_KEY ? resendMailer(env.RESEND_API_KEY) : null, from: env.MAIL_FROM || "Job Radar <radar@localhost>" };
  return { provider, mailer: env.SMTP_USER && env.SMTP_APP_PASSWORD ? smtpMailer({ user: env.SMTP_USER, appPassword: env.SMTP_APP_PASSWORD }) : null, from: env.MAIL_FROM || `Job Radar <${env.SMTP_USER || "radar@localhost"}>` };
}

/** Dry-run mailer: writes the message to disk and sends nothing. */
export function fileMailer(dir: string): Mailer {
  let n = 0;
  return {
    async send(msg) {
      mkdirSync(dir, { recursive: true });
      const id = `dryrun-${Date.now()}-${++n}`;
      writeFileSync(`${dir}/${id}.html`, msg.html);
      writeFileSync(`${dir}/${id}.txt`, `To: ${msg.to}\nFrom: ${msg.from}\nSubject: ${msg.subject}\n${Object.entries(msg.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${msg.text}`);
      return { id };
    },
  };
}

/** Signed unsubscribe link: HMAC(userId) so a link can't be forged for another user. Verified by the unsubscribe function. */
export const unsubSig = (secret: string, userId: string) => createHmac("sha256", secret).update(userId).digest("hex").slice(0, 32);
export const unsubUrl = (base: string, secret: string, userId: string) => `${base}?u=${encodeURIComponent(userId)}&t=${unsubSig(secret, userId)}`;

/** Alerts go to the operator only (ALERT_TO), never to a user. */
export function makeAlerter(mailer: Mailer | null, o: { to?: string; from?: string }) {
  return async (subject: string, body: string) => {
    console.error(`[ALERT] ${subject}\n${body}`);
    if (!mailer || !o.to || !o.from) { console.error(`[ALERT] NOT emailed: ${!mailer ? "no mailer" : !o.to ? "no recipient" : "no sender"} configured`); return; }
    try {
      const { id } = await mailer.send({ from: o.from, to: o.to, subject: `[job-radar] ${subject}`, html: `<pre>${body.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`, text: body });
      console.error(`[ALERT] emailed, message id ${id}`);
    }
    catch (e) { console.error(`[ALERT] could not send alert email: ${(e as Error).message}`); }
  };
}
export type Alerter = ReturnType<typeof makeAlerter>;
