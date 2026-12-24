/** The stored criteria as the pipeline reads them: every user's city widened to its metro (data/metros.yaml). */
import { readFileSync } from "node:fs";
import path from "node:path";
import { CriteriaConfig, expandMetros, Metros, type Metro } from "@job-radar/core";
import { parse } from "yaml";

let cache: Metro[] | null = null;
const metros = () => (cache ??= Metros.parse(parse(readFileSync(path.join(process.cwd(), "../../data/metros.yaml"), "utf8"))).metros);
export const parseCriteria = (config: unknown): CriteriaConfig => expandMetros(CriteriaConfig.parse(config), metros());
