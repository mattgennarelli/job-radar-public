import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";

export interface ManifestUser { key: string; email: string; timezone: string; plan: "free" | "paid"; profile: string; criteria: string; parsed_profile: unknown; /** Google Sheet tracker id (optional) */ sheet_id?: string; /** 'paused' = no matching, no delivery (e.g. profile pending) */ status?: "active" | "paused"; /** no unsubscribe link / privacy note in digests; never held for a missing https unsubscribe (known recipients only) */ trusted_recipient?: boolean }

/** Folder holding users.yaml and the files it names: gitignored private/seeds, or JOB_RADAR_SEEDS_DIR. Never falls back to the
 *  fictional examples in data/seeds, so a setup command can't create made-up users in a real database by accident. */
export function seedsDir(root: URL): URL {
  const d = process.env.JOB_RADAR_SEEDS_DIR;
  return d ? new URL(`${pathToFileURL(resolve(fileURLToPath(root), d)).href}/`) : new URL("private/seeds/", root);
}

/** users.yaml in the seeds folder: the only place users are described for setup commands. */
export function loadManifest(root: URL): { users: ManifestUser[]; read: (f: string) => string } {
  const dir = seedsDir(root);
  if (!existsSync(new URL("users.yaml", dir))) throw new Error(`no users.yaml in ${fileURLToPath(dir)} (see data/seeds for the format, or set JOB_RADAR_SEEDS_DIR)`);
  const read = (f: string) => readFileSync(new URL(f, dir), "utf8");
  const doc = parse(read("users.yaml")) as { users: ManifestUser[] };
  return { users: doc.users, read };
}

export function userByKey(users: ManifestUser[], key: string | undefined): ManifestUser {
  const u = users.find((x) => x.key === key);
  if (!u) throw new Error(`unknown --user=${key ?? "(missing)"}; manifest users: ${users.map((x) => x.key).join(", ")}`);
  return u;
}
