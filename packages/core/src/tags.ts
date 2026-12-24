/** Title keywords that force a function tag regardless of what extraction tagged (the title is the strongest signal for these roles). */
const TITLE_TAGS: [RegExp, string][] = [
  [/\b(deployed engineer|forward[\s-]+deployed|solutions? engineer|deployment strategist|customer engineer)/i, "forward_deployed_eng"],
  [/\b(biz[\s-]?ops|business operations|strategy\s*(?:&|and|\/)\s*operations|strategic operations|strategic initiatives|business strategy|chief of staff|founder['’]?s?['’]? associate|special projects)\b/i, "bizops"],
  [/\b(biz[\s-]?ops|business operations|strategy\s*(?:&|and|\/)\s*operations|strategic operations|strategic initiatives|business strategy|chief of staff|founder['’]?s?['’]? associate|special projects)\b/i, "strategy_operations"],
  [/\bproduct (?:manager|management)\b/i, "product_management"],
];

/** Extract tags plus any forced by the title. Never removes a tag. */
export function effectiveTags(title: string, tags: string[]): string[] {
  const out = new Set(tags);
  for (const [re, tag] of TITLE_TAGS) if (re.test(title)) out.add(tag);
  return [...out];
}
