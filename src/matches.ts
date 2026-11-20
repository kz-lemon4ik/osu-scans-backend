import { TOP_ROWS, type SavedScan } from "./submissions";

const PP_MATCH = 1e-6;

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function topMatches(scan: SavedScan): (number | null)[] {
  const lost = Array.isArray(scan.lost) ? scan.lost.map(objectOf) : [];
  const top = objectOf(scan.potential)?.rows;
  const used = new Set<number>();
  return (Array.isArray(top) ? top.slice(0, TOP_ROWS) : []).map((value) => {
    const entry = objectOf(value);
    if (!entry || entry.lost !== true || !finite(entry.pp) || !finite(entry.beatmap_id)) {
      return null;
    }
    const pp = entry.pp;
    const index = lost.findIndex((row, at) => row !== null && !used.has(at) && row.beatmap_id === entry.beatmap_id && finite(row.pp) && Math.abs(row.pp - pp) <= PP_MATCH);
    if (index < 0) {
      return null;
    }
    used.add(index);
    return index;
  });
}
