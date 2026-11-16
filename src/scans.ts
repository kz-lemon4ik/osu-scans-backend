import type { Env } from "./env";
import type { SavedScan } from "./submissions";

export function keyOf(id: string): string {
  return `submissions/${id}.json.gz`;
}

export async function loadScan(env: Env, id: string): Promise<SavedScan | null> {
  const object = await env.SUBMISSIONS.get(keyOf(id));
  if (!object) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text());
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as SavedScan) : null;
  } catch {
    return null;
  }
}
