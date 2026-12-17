/**
 * Pure pagination helpers shared by PaginationBar and list routes.
 */

export type PaginationToken = number | "ellipsis-left" | "ellipsis-right";

export function computeTotalPages(
  total: number | null | undefined,
  pageSize: number,
): number | null {
  if (total === null || total === undefined || !Number.isFinite(total) || total < 0) {
    return null;
  }
  const safeSize = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 1;
  return Math.max(1, Math.ceil(total / safeSize));
}

export function clampPage(page: number, totalPages: number | null): number {
  const safe = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  if (totalPages !== null && Number.isFinite(totalPages) && totalPages >= 1) {
    return Math.min(Math.floor(totalPages), safe);
  }
  return safe;
}

/**
 * Build a fixed-budget window of page numbers and ellipsis markers so the
 * pagination bar never jitters horizontally while stepping through pages.
 */
export function buildPaginationTokens(
  currentPage: number,
  totalPages: number,
  siblingCount = 1,
): PaginationToken[] {
  const safeTotal = Number.isFinite(totalPages) ? Math.max(1, Math.floor(totalPages)) : 1;
  if (safeTotal <= 1) return [1];

  const siblings = Number.isFinite(siblingCount) ? Math.max(0, Math.floor(siblingCount)) : 1;
  const maxVisibleSlots = siblings * 2 + 5;
  if (safeTotal <= maxVisibleSlots) {
    return Array.from({ length: safeTotal }, (_, i) => i + 1);
  }

  const current = clampPage(currentPage, safeTotal);
  const leftSibling = Math.max(2, current - siblings);
  const rightSibling = Math.min(safeTotal - 1, current + siblings);
  const showLeftDots = leftSibling > 2;
  const showRightDots = rightSibling < safeTotal - 1;

  if (!showLeftDots && showRightDots) {
    const leftCount = 3 + siblings * 2;
    const tokens: PaginationToken[] = [];
    for (let p = 1; p <= leftCount; p += 1) tokens.push(p);
    tokens.push("ellipsis-right", safeTotal);
    return tokens;
  }

  if (showLeftDots && !showRightDots) {
    const rightCount = 3 + siblings * 2;
    const tokens: PaginationToken[] = [1, "ellipsis-left"];
    for (let p = safeTotal - rightCount + 1; p <= safeTotal; p += 1) tokens.push(p);
    return tokens;
  }

  const tokens: PaginationToken[] = [1, "ellipsis-left"];
  for (let p = leftSibling; p <= rightSibling; p += 1) tokens.push(p);
  tokens.push("ellipsis-right", safeTotal);
  return tokens;
}

export function parsePageJumpInput(raw: string, totalPages: number | null): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return clampPage(parsed, totalPages);
}
