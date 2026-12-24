/** "Found today / yesterday / Tuesday, December 22", in the user's own time zone. "Found", not "Sent": first matches show up whether or not an email reached anyone. */
export function dayKey(at: string | Date, timeZone: string): string {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at)); }
  catch { return new Date(at).toISOString().slice(0, 10); }
}
export function dayLabel(key: string, today: string): string {
  const noon = (k: string) => Date.parse(`${k}T12:00:00Z`);
  const ago = Math.round((noon(today) - noon(key)) / 864e5);
  if (ago === 0) return "Found today";
  if (ago === 1) return "Found yesterday";
  return `Found ${new Date(noon(key)).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC", ...(key.slice(0, 4) !== today.slice(0, 4) && { year: "numeric" }) })}`;
}
