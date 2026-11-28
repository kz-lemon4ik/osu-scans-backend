import type { SavedScan } from "./submissions";

export function onlinePp(scan: SavedScan): Map<number, number> {
  const potential = scan.potential as { online?: unknown } | null | undefined;
  const online = Array.isArray(potential?.online) ? (potential.online as { beatmap_id?: unknown; pp?: unknown }[]) : [];
  const known = new Map<number, number>();
  for (const row of online) {
    if (Number.isInteger(row?.beatmap_id) && typeof row.pp === "number" && Number.isFinite(row.pp) && !known.has(row.beatmap_id as number)) {
      known.set(row.beatmap_id as number, row.pp);
    }
  }
  return known;
}

export function withOnline(row: Record<string, unknown>, online: Map<number, number>): Record<string, unknown> {
  const known = Number.isInteger(row.beatmap_id) ? online.get(row.beatmap_id as number) : undefined;
  if (known === undefined) {
    return row;
  }
  const kept = typeof row.kept_pp === "number" && Number.isFinite(row.kept_pp) ? row.kept_pp : 0;
  return { ...row, counted_pp: Math.max(known, kept) };
}
