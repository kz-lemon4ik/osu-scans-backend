export const DAY_S = 86_400;
export const OSU_START_S = 1_167_609_600;
export const MAX_ID = 4_294_967_295;
export const MAX_PP = 1_000_000;
export const MAX_TEXT = 512;

export function whole(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;
}

export function amount(value: unknown, max = MAX_PP): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
}

export function dated(value: unknown, nowS: number): value is number {
  return Number.isInteger(value) && (value as number) >= OSU_START_S && (value as number) <= nowS + DAY_S;
}

export function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export const MODS = /^(?:[A-Z][A-Z0-9])*$/;
export const MAX_MODS = 32;

export const GRADES = new Set(["XH", "X", "SH", "S", "A", "B", "C", "D"]);
export const HIT_COUNTS = ["n300", "n100", "n50", "misses"];
