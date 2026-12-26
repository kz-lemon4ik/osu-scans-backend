import type { Env } from "./env";
import { chunked } from "./gate";
import { LOGIN_TTL_S } from "./login";
import { removeObjects } from "./objects";
import { erase } from "./submissions";

export const DAILY = "17 4 * * *";
const SETTLE_S = 3600;
const HOUR_S = 3600;
const VALUES_PER_QUERY = 90;
const LIST_LIMIT = 1000;
const PRIVATE_KEPT = 20;
const ERASED_PER_RUN = 500;

async function present(env: Env, sql: string, values: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const part of chunked(values, VALUES_PER_QUERY)) {
    const { results } = await env.DB.prepare(`${sql} (${part.map(() => "?").join(", ")})`)
      .bind(...part)
      .all<{ value: string }>();
    for (const { value } of results) {
      found.add(value);
    }
  }
  return found;
}

async function strays(env: Env, prefix: string, beforeS: number, known: (keys: string[]) => Promise<Set<string>>): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.SUBMISSIONS.list({ prefix, cursor, limit: LIST_LIMIT });
    const settled = page.objects.filter((object) => object.uploaded.getTime() / 1000 < beforeS).map((object) => object.key);
    const kept = await known(settled);
    await removeObjects(
      env,
      settled.filter((key) => !kept.has(key)),
    );
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

async function trimPrivate(env: Env): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id, osu_id FROM (SELECT id, osu_id, ROW_NUMBER() OVER (PARTITION BY osu_id ORDER BY created_at DESC, id DESC) AS place FROM submissions WHERE visibility = 'private' AND published_at IS NULL) WHERE place > ? LIMIT ?",
  )
    .bind(PRIVATE_KEPT, ERASED_PER_RUN)
    .all<{ id: string; osu_id: number }>();
  for (const { id, osu_id } of results) {
    await erase(env, id, osu_id);
  }
}

export async function sweep(env: Env, nowS: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(nowS),
    env.DB.prepare("DELETE FROM scan_reports WHERE at <= ?").bind(nowS - 30 * 24 * HOUR_S),
    env.DB.prepare("UPDATE scan_reports SET account = NULL WHERE account IS NOT NULL AND at <= ?").bind(nowS - 60),
    env.DB.prepare("DELETE FROM logins WHERE created_at <= ?").bind(nowS - LOGIN_TTL_S),
    env.DB.prepare("DELETE FROM submission_log WHERE at <= ?").bind(nowS - HOUR_S),
  ]);
  await trimPrivate(env);
  const beforeS = nowS - SETTLE_S;
  const { results } = await env.DB.prepare(
    "DELETE FROM replays WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM submission_replays l WHERE l.sha256 = replays.sha256) RETURNING object_key",
  )
    .bind(beforeS)
    .all<{ object_key: string }>();
  await removeObjects(
    env,
    results.map((result) => result.object_key),
  );
  await strays(env, "replays/", beforeS, (keys) => present(env, "SELECT object_key AS value FROM replays WHERE object_key IN", keys));
  await strays(env, "images/", beforeS, (keys) => present(env, "SELECT object_key AS value FROM images WHERE object_key IN", keys));
  await strays(env, "submissions/", beforeS, async (keys) => {
    const ids = await present(
      env,
      "SELECT id AS value FROM submissions WHERE id IN",
      keys.map((key) => key.slice("submissions/".length, -".json.gz".length)),
    );
    return new Set(keys.filter((key) => ids.has(key.slice("submissions/".length, -".json.gz".length))));
  });
}
