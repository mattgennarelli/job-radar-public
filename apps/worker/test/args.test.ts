import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { checkArgs, CLI_FLAGS, CLI_OPTS } from "../src/args.js";

describe("CLI argument check", () => {
  it("accepts --flag and --option=value", () => {
    expect(checkArgs(["deliver", "--dry-run", "--only=a@b.c,d@e.f", "--now=2026-12-01T12:00:00Z"])).toEqual([]);
    expect(checkArgs(["extract", "--batch", "--source=oracle:bdo,workday:pmx", "--confirm-large"])).toEqual([]);
    expect(checkArgs([])).toEqual([]);
  });
  it("rejects malformed and unknown arguments", () => {
    expect(checkArgs(["extract", "--source", "oracle:bdo"])).toEqual(["--source needs a value: --source=...", expect.stringContaining('"oracle:bdo": malformed')]);
    expect(checkArgs(["deliver", "-dry-run"])[0]).toMatch(/malformed/);
    expect(checkArgs(["deliver", "—dry-run"])[0]).toMatch(/malformed/);                       // em dash from a pasted command
    expect(checkArgs(["deliver", "--dryrun"])).toEqual(["--dryrun: unknown flag"]);
    expect(checkArgs(["deliver", "--dry-run=true"])).toEqual(["--dry-run takes no value"]);
    expect(checkArgs(["extract", "--limit="])).toEqual(["--limit= is empty"]);
    expect(checkArgs(["extract", "--Limit=5"])[0]).toMatch(/malformed/);
    expect(checkArgs(["--dry-run"])[0]).toMatch(/command name/);
  });
  it("the known names are exactly the ones cli.ts reads", () => {
    const src = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    const read = (fn: string) => new Set([...src.matchAll(new RegExp(`\\b${fn}\\("([a-z0-9-]+)"\\)`, "g"))].map((m) => m[1]!));
    expect([...read("flag")].sort()).toEqual([...CLI_FLAGS].sort());
    expect([...read("opt")].sort()).toEqual([...CLI_OPTS].sort());
  });
});
