import type { Env } from "./env";
import { chunked } from "./gate";

const KEYS_PER_DELETE = 1000;

export async function removeObjects(env: Env, keys: string[]): Promise<void> {
  for (const part of chunked(keys, KEYS_PER_DELETE)) {
    await env.SUBMISSIONS.delete(part);
  }
}
