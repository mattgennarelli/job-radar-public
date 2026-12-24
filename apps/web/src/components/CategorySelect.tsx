"use client";
import { useRouter } from "next/navigation";
import { useTransition } from "react";

export function CategorySelect({ status, category, options }: { status: string; category: string; options: string[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <select aria-label="Category" value={category} aria-busy={pending}
      onChange={(e) => start(() => router.push(`/matches?${new URLSearchParams({ ...(status && { status }), ...(e.target.value && { category: e.target.value }) })}`))}>
      <option value="">All categories</option>
      {options.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}
