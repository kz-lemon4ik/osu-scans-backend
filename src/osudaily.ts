import type { Env } from "./env";

const RANK_URL = "https://osudaily.net/api/pp.php";
const TIMEOUT_MS = 3000;
const GAP_MS = 1000;

export async function rankOf(env: Env, pp: number): Promise<number | null> {
  if (!env.OSUDAILY_KEY || !Number.isFinite(pp) || pp <= 0) {
    return null;
  }
  const query = new URLSearchParams({ k: env.OSUDAILY_KEY, t: "pp", v: pp.toFixed(2), m: "0" });
  try {
    const response = await fetch(`${RANK_URL}?${query}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) {
      return null;
    }
    const value = (await response.json<{ rank?: unknown }>()).rank;
    const rank = typeof value === "string" ? Number(value) : value;
    return typeof rank === "number" && Number.isInteger(rank) && rank > 0 ? rank : null;
  } catch {
    return null;
  }
}

export function ranker(env: Env): (pp: number | null) => Promise<number | null> {
  let last = Number.NEGATIVE_INFINITY;
  return async (pp) => {
    if (!env.OSUDAILY_KEY || pp === null) {
      return null;
    }
    const wait = last + GAP_MS - Date.now();
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    last = Date.now();
    return rankOf(env, pp);
  };
}
