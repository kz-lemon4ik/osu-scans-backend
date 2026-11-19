import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sweep } from "../src/sweep";
import { bearer, scanOf } from "./helpers";

const nowS = () => Math.floor(Date.now() / 1000);

describe("the daily sweep", () => {
  it("removes expired sessions and logins and keeps the live ones", async () => {
    const now = nowS();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sessions (token_hash, osu_id, kind, created_at, expires_at) VALUES ('old', 7, 'app', 0, ?)").bind(now - 1),
      env.DB.prepare("INSERT INTO sessions (token_hash, osu_id, kind, created_at, expires_at) VALUES ('live', 7, 'app', 0, ?)").bind(now + 3600),
      env.DB.prepare("INSERT INTO logins (state, kind, browser, created_at) VALUES ('stale', 'app', 'b', ?)").bind(now - 3600),
      env.DB.prepare("INSERT INTO logins (state, kind, browser, created_at) VALUES ('fresh', 'app', 'b', ?)").bind(now - 60),
    ]);
    await sweep(env, now);
    expect(await env.DB.prepare("SELECT token_hash FROM sessions").all()).toMatchObject({ results: [{ token_hash: "live" }] });
    expect(await env.DB.prepare("SELECT state FROM logins").all()).toMatchObject({ results: [{ state: "fresh" }] });
  });

  it("keeps the twenty newest private scans of each player, every published one and every unpublished one", async () => {
    const owner = await bearer(7);
    const send = (osuId: number, headers: Record<string, string>, made: number) =>
      SELF.fetch("https://api.test/api/v1/submissions", {
        method: "POST",
        headers,
        body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanOf(osuId, { made_at: made }) }),
      }).then((answer) => answer.json<{ id: string }>());
    const ids: string[] = [];
    for (let made = 0; made < 23; made++) {
      ids.push((await send(7, owner, 1_790_000_000 + made)).id);
      await env.DB.prepare("UPDATE submission_log SET at = at - 7200").run();
      await env.DB.prepare("UPDATE submissions SET created_at = created_at - 1 WHERE osu_id = 7").run();
    }
    await env.DB.prepare("UPDATE submissions SET visibility = 'public' WHERE id = ?").bind(ids[0]).run();
    await env.DB.prepare("UPDATE submissions SET published_at = 1 WHERE id = ?").bind(ids[2]).run();
    const other = (await send(8, await bearer(8), 1_790_000_000)).id;
    await sweep(env, nowS());
    const left = (await env.DB.prepare("SELECT id FROM submissions").all<{ id: string }>()).results.map((row) => row.id);
    expect(left).toHaveLength(23);
    expect(left).toContain(ids[0]);
    expect(left).toContain(ids[2]);
    expect(left).toContain(other);
    expect(left).not.toContain(ids[1]);
    expect((await env.SUBMISSIONS.list({ prefix: "submissions/" })).objects).toHaveLength(23);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM submission_log").first<{ count: number }>())?.count).toBe(1);
  });

  it("forgets a flagged check two years after it happened", async () => {
    const now = nowS();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO scan_flags (submission_id, osu_id, at) VALUES ('old', 7, ?)").bind(now - 2 * 365 * 24 * 3600 - 1),
      env.DB.prepare("INSERT INTO scan_flags (submission_id, osu_id, at) VALUES ('new', 7, ?)").bind(now - 3600),
    ]);
    await sweep(env, now);
    expect((await env.DB.prepare("SELECT submission_id FROM scan_flags").all()).results).toEqual([{ submission_id: "new" }]);
  });
});
