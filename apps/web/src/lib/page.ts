import { PAGE_SIZE } from "./matches";

export function paginate<T>(all: T[], requested: string | undefined): { items: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(requested)) || 1));
  return { items: all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), page, pages };
}
