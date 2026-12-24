"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const PAGES = [["/matches", "Matches"], ["/tracker", "Tracker"], ["/profile", "Profile"], ["/criteria", "Criteria"]] as const;

export function NavLinks() {
  const path = usePathname();
  return <nav aria-label="Main">{PAGES.map(([href, label]) => <Link key={href} href={href} aria-current={path === href ? "page" : undefined}>{label}</Link>)}</nav>;
}
