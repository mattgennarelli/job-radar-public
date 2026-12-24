import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { CriteriaConfig, expandMetros, Metros, type Metro } from "@job-radar/core";

let cache: Metro[] | null = null;
/** data/metros.yaml (generic metro areas). */
export function loadMetros(): Metro[] {
  if (process.env.METROS === "0") return [];       // comparison runs only
  return (cache ??= Metros.parse(parse(readFileSync(new URL("../../../data/metros.yaml", import.meta.url), "utf8"))).metros);
}
/** Parse a stored criteria config with every user's city widened to its metro. Use this wherever the criteria drive matching, delivery or the Sheet. */
export const parseCriteria = (config: unknown): CriteriaConfig => expandMetros(CriteriaConfig.parse(config), loadMetros());
