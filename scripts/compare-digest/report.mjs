/** Print the differences between the two selections written by select.ts. */
import { readFileSync } from "node:fs";

const [baseFile, newFile, base, next, now] = process.argv.slice(2);
const read = (f) => new Map(JSON.parse(readFileSync(f, "utf8")).map((u) => [u.email, u]));
const a = read(baseFile), b = read(newFile);
const picked = (u) => u.trace.filter((t) => t.outcome === "picked").sort((x, y) => x.pos - y.pos);
const name = (t) => `${t.company} | ${t.title}`;

console.log(`\nDigest selection at ${now}: ${base} vs ${next}`);
let different = false;
for (const email of new Set([...a.keys(), ...b.keys()])) {
  const x = a.get(email), y = b.get(email);
  console.log(`\n== ${email}`);
  if (!x || !y) { different = true; console.log(`  only in ${x ? base : next}`); continue; }
  console.log(`  years of experience: ${x.yoe} vs ${y.yoe}`);
  console.log(`  outcome: ${x.outcome} (${x.newCount ?? 0} new, ${x.stillOpenCount ?? 0} still open) vs ${y.outcome} (${y.newCount ?? 0} new, ${y.stillOpenCount ?? 0} still open)`);
  const px = picked(x).map(name), py = picked(y).map(name);
  if (px.join("\n") === py.join("\n")) console.log(`  picked: the same ${px.length} job(s), in the same order`);
  else {
    different = true;
    console.log(`  picked differs.`);
    for (const [label, list] of [[base, px], [next, py]]) { console.log(`  ${label}:`); list.forEach((j, i) => console.log(`    ${i + 1}. ${j}`)); }
  }
  const before = new Map(x.trace.map((t) => [t.id, t])), after = new Map(y.trace.map((t) => [t.id, t]));
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((id) => before.get(id)?.outcome !== after.get(id)?.outcome);
  console.log(`  verified matches considered: ${before.size} vs ${after.size}; ${changed.length} ended at a different stage`);
  for (const id of changed.slice(0, 25)) {
    const l = before.get(id), r = after.get(id);
    console.log(`    ${name(l ?? r)}: ${l?.outcome ?? "not considered"} -> ${r?.outcome ?? "not considered"}${r?.detail ? ` (${r.detail})` : ""}`);
  }
  if (x.yoe !== y.yoe || changed.length || x.outcome !== y.outcome) different = true;
}
console.log(different ? "\nRESULT: DIFFERENCES. Read them before merging." : "\nRESULT: same selection for every user.");
