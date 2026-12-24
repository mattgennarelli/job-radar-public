"use client";
import { useEffect, useState } from "react";

/** The browser's time zone, so a new account's digest arrives at the right local hour. */
export function TimezoneField() {
  const [zone, setZone] = useState("");
  useEffect(() => setZone(Intl.DateTimeFormat().resolvedOptions().timeZone), []);
  return <input type="hidden" name="timezone" value={zone} />;
}
