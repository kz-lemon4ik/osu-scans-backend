import { SELF, createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { saveAccount } from "../src/auth";
import { MONTHLY_WRITES } from "../src/budget";
import { QUOTA, attach } from "../src/replays";
import { removeOwn } from "../src/submissions";
import { sweep } from "../src/sweep";
import { bearer, lostRow, scanOf } from "./helpers";
import { replayBytes, replayParts } from "./osr-builder";
import { keyOf } from "../src/scans";

interface Sent {
  id: string;
  headers: Record<string, string>;
}

async function submitted(osuId = 7, overrides: Record<string, unknown> = {}): Promise<Sent> {
  await saveAccount(env.DB, { id: osuId, username: "Synthetic", previous_usernames: [] }, Math.floor(Date.now() / 1000));
  await env.DB.prepare("UPDATE submission_log SET at = at - 7200 WHERE osu_id = ?").bind(osuId).run();
  const headers = await bearer(osuId);
  const response = await SELF.fetch("https://api.test/api/v1/submissions", {
    method: "POST",
    headers,
    body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanOf(osuId, overrides) }),
  });
  const { id } = await response.json<{ id: string }>();
  return { id, headers };
}

async function publish({ id, headers }: Sent): Promise<void> {
  expect((await SELF.fetch(`https://api.test/api/v1/submissions/${id}/publish`, { method: "POST", headers })).status).toBe(200);
}

function put({ id, headers }: Sent, row: number | string, body: Uint8Array): Promise<Response> {
  return SELF.fetch(`https://api.test/api/v1/submissions/${id}/replays/${row}`, { method: "PUT", headers, body });
}

function remove({ id, headers }: Sent): Promise<Response> {
  return SELF.fetch(`https://api.test/api/v1/submissions/${id}`, { method: "DELETE", headers });
}

function served(sha256: string): Promise<Response> {
  return SELF.fetch(`https://replays.test/api/v1/replays/${sha256}`);
}

async function hashOf(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function storedFiles(): Promise<string[]> {
  return (await env.SUBMISSIONS.list({ prefix: "replays/" })).objects.map((object) => object.key.split("/")[1].replace(/\.osr$/, ""));
}

async function storedBytes(sha256: string): Promise<Uint8Array | null> {
  const row = await env.DB.prepare("SELECT object_key FROM replays WHERE sha256 = ?").bind(sha256).first<{ object_key: string }>();
  const stored = row ? await env.SUBMISSIONS.get(row.object_key) : null;
  return stored ? new Uint8Array(await stored.arrayBuffer()) : null;
}

function nowS(): number {
  return Math.floor(Date.now() / 1000);
}

function putRequest({ id, headers }: Sent, row: number, body: Uint8Array): Request {
  return new Request(`https://api.test/api/v1/submissions/${id}/replays/${row}`, { method: "PUT", headers, body });
}

function deleteRequest({ id, headers }: Sent): Request {
  return new Request(`https://api.test/api/v1/submissions/${id}`, { method: "DELETE", headers });
}

async function leftovers(): Promise<unknown> {
  return env.DB.prepare("SELECT (SELECT COUNT(*) FROM replays) + (SELECT COUNT(*) FROM submission_replays) AS n").first();
}

function racing(db: D1Database, when: (sql: string) => boolean, before: () => Promise<void>): D1Database {
  let pending: (() => Promise<void>) | null = before;
  const fire = async (): Promise<void> => {
    const hook = pending;
    pending = null;
    await hook?.();
  };
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === "bind") {
          return (...values: unknown[]) => wrap(target.bind(...values), sql);
        }
        if (key === "run" || key === "first" || key === "all" || key === "raw") {
          return async (...args: unknown[]) => {
            await fire();
            return (target[key] as (...rest: unknown[]) => unknown).apply(target, args);
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, statement);
    return proxy;
  };
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => (when(sql) ? wrap(target.prepare(sql), sql) : target.prepare(sql));
      }
      if (key === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (statements.some((statement) => real.has(statement))) {
            await fire();
          }
          return target.batch(statements.map((statement) => real.get(statement) ?? statement));
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const file = replayBytes(replayParts());

describe("replays", () => {
  it("a replay of the claimed play is stored once by its hash", async () => {
    const sent = await submitted();
    const first = await put(sent, 0, file);
    expect(first.status).toBe(200);
    const { sha256 } = await first.json<{ sha256: string }>();
    expect(sha256).toBe(await hashOf(file));
    expect((await put(sent, 0, file)).status).toBe(200);
    expect(await storedFiles()).toEqual([sha256]);
    expect(await storedBytes(sha256)).toEqual(file);
    expect(await env.DB.prepare("SELECT sha256, size FROM replays").all()).toMatchObject({ results: [{ sha256, size: file.length }] });
  });

  it("a second replay of a scan is checked without reading the scan file again", async () => {
    const sent = await submitted();
    expect((await put(sent, 0, file)).status).toBe(200);
    await env.SUBMISSIONS.delete(keyOf(sent.id));
    expect((await put(sent, 0, file)).status).toBe(200);
  });

  it("a file that is not a replay is refused", async () => {
    const sent = await submitted();
    for (const body of [new TextEncoder().encode("<script>alert(1)</script>"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), replayBytes(replayParts({ tail: [0] }))]) {
      const response = await put(sent, 0, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "not_a_replay" });
    }
    expect(await storedFiles()).toEqual([]);
  });

  it("a replay of another play is refused", async () => {
    const sent = await submitted();
    for (const overrides of [
      { score: 900_001 },
      { beatmap_md5: "0".repeat(31) + "2" },
      { mods: 8 },
      { mods: 72 | 128 },
      { n100: 11 },
      { misses: 3 },
      { max_combo: 701 },
      { played_at_s: 1_700_000_002 },
    ]) {
      const response = await put(sent, 0, replayBytes(replayParts(overrides)));
      expect(response.status, JSON.stringify(overrides)).toBe(400);
      expect(await response.json()).toEqual({ error: "replay_mismatch" });
    }
    expect((await put(sent, 1, file)).status).toBe(400);
    expect(await storedFiles()).toEqual([]);
  });

  it("a replay numbered by another server is refused", async () => {
    const sent = await submitted();
    for (const online_id of [1, 85_412_347, 999_999_999]) {
      const response = await put(sent, 0, replayBytes(replayParts({ online_id })));
      expect(response.status, String(online_id)).toBe(400);
      expect(await response.json()).toEqual({ error: "replay_mismatch" });
    }
    expect((await put(sent, 0, replayBytes(replayParts({ online_id: 0 })))).status).toBe(200);
    expect((await put(sent, 0, replayBytes(replayParts({ online_id: 1_000_000_000 })))).status).toBe(200);
  });

  it("only the owner attaches replays, to plays the scan holds, within the size limit", async () => {
    const sent = await submitted(7);
    const foreign = await put({ id: sent.id, headers: await bearer(8) }, 0, file);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });
    expect((await put({ id: sent.id, headers: {} }, 0, file)).status).toBe(401);
    const missing = await put(sent, 2, file);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "no_such_play" });
    expect((await put(sent, "x", file)).status).toBe(404);
    const huge = await put(sent, 0, new Uint8Array(4 * 1024 * 1024 + 1));
    expect(huge.status).toBe(413);
    expect(await huge.json()).toEqual({ error: "too_big" });
  });

  it("a player past 100 MB is refused and keeps what was stored", async () => {
    const sent = await submitted();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO replays (sha256, size, created_at) VALUES (?, ?, 1)").bind("a".repeat(64), 100 * 1024 * 1024 - 10),
      env.DB.prepare("INSERT INTO submission_replays (submission_id, row, sha256) VALUES (?, 1, ?)").bind(sent.id, "a".repeat(64)),
    ]);
    const response = await put(sent, 0, file);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "quota" });
    expect(await env.DB.prepare("SELECT row FROM submission_replays").all()).toMatchObject({ results: [{ row: 1 }] });
    expect(await storedFiles()).toEqual([]);
  });

  it("a replay of a private submission is not served, a public one is served as an attachment", async () => {
    const sent = await submitted();
    const { sha256 } = await (await put(sent, 0, file)).json<{ sha256: string }>();
    expect((await served(sha256)).status).toBe(404);
    await publish(sent);
    const response = await served(sha256);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${sha256}.osr"`);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(file);
    expect((await served("0".repeat(64))).status).toBe(404);
    expect((await served("not-a-hash")).status).toBe(404);
  });

  it("a file shared by two submissions stays until both are gone", async () => {
    const first = await submitted(7);
    const second = await submitted(7, { made_at: 1_790_000_100 });
    await publish(second);
    const { sha256 } = await (await put(first, 0, file)).json<{ sha256: string }>();
    expect((await put(second, 0, file)).status).toBe(200);
    expect((await remove(first)).status).toBe(204);
    expect(await storedFiles()).toEqual([sha256]);
    expect((await served(sha256)).status).toBe(200);
    expect((await remove(second)).status).toBe(204);
    expect(await storedFiles()).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM replays").first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM submission_replays").first()).toEqual({ n: 0 });
  });

  it("replacing a play's replay lets the old file go when nobody uses it", async () => {
    const sent = await submitted();
    const other = replayBytes(replayParts({ life: "0|1," }));
    const { sha256 } = await (await put(sent, 0, file)).json<{ sha256: string }>();
    const replaced = await (await put(sent, 0, other)).json<{ sha256: string }>();
    expect(replaced.sha256).not.toBe(sha256);
    expect(await storedFiles()).toEqual([replaced.sha256]);
  });

  it("a submission's page shows which lost plays have a replay", async () => {
    const sent = await submitted();
    await publish(sent);
    const { sha256 } = await (await put(sent, 0, file)).json<{ sha256: string }>();
    const page = await (await SELF.fetch(`https://api.test/api/submission/${sent.id}`)).json<{ lost_scores: { replay: string | null }[] }>();
    expect(page.lost_scores.map((row) => row.replay)).toEqual([sha256, null]);
  });

  it("a replay under the account's name or a previous one is stored", async () => {
    const sent = await submitted();
    await saveAccount(env.DB, { id: 7, username: "Renamed", previous_usernames: ["synthetic"] }, Math.floor(Date.now() / 1000));
    expect((await put(sent, 0, file)).status).toBe(200);
    expect((await put(sent, 0, replayBytes(replayParts({ player_name: "renamed" })))).status).toBe(200);
  });

  it("a replay under another name is refused", async () => {
    const sent = await submitted();
    for (const player_name of ["Someone Else", ""]) {
      const response = await put(sent, 0, replayBytes(replayParts({ player_name })));
      expect(response.status, player_name).toBe(400);
      expect(await response.json()).toEqual({ error: "replay_player" });
    }
    expect(await storedFiles()).toEqual([]);
  });

  it("one file is not attached to two plays of a submission", async () => {
    const sent = await submitted(7, { lost: [lostRow(1), lostRow(1)] });
    expect((await put(sent, 0, file)).status).toBe(200);
    const twice = await put(sent, 1, file);
    expect(twice.status).toBe(409);
    expect(await twice.json()).toEqual({ error: "replay_used" });
    expect((await put(sent, 0, file)).status).toBe(200);
  });
  it("a file a delete lets go while another scan links it stays downloadable", async () => {
    const first = await submitted(7);
    const second = await submitted(7, { made_at: 1_790_000_100 });
    await publish(second);
    const { sha256 } = await (await put(first, 0, file)).json<{ sha256: string }>();
    const deleting = racing(env.DB, (sql) => sql.startsWith("INSERT INTO submission_replays"), async () => {
      expect((await remove(first)).status).toBe(204);
    });
    expect((await attach(putRequest(second, 0, file), { ...env, DB: deleting }, nowS(), second.id, 0, createExecutionContext())).status).toBe(200);
    const download = await served(sha256);
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(file);
  });

  it("a replay attached while its submission is deleted leaves nothing behind", async () => {
    const sent = await submitted(7);
    const deleting = racing(
      env.DB,
      (sql) => sql.startsWith("INSERT INTO submission_replays") && !sql.includes("EXISTS (SELECT 1 FROM replays"),
      async () => {
        expect((await remove(sent)).status).toBe(204);
      },
    );
    expect((await attach(putRequest(sent, 0, file), { ...env, DB: deleting }, nowS(), sent.id, 0, createExecutionContext())).status).toBe(404);
    expect(await storedFiles()).toEqual([]);
    expect(await leftovers()).toEqual({ n: 0 });
  });

  it("a replay linked while its submission is deleted goes with it", async () => {
    const deleted = await submitted(7);
    const other = await submitted(7, { made_at: 1_790_000_100 });
    const { sha256 } = await (await put(other, 0, file)).json<{ sha256: string }>();
    const linking = racing(env.DB, (sql) => sql.startsWith("DELETE FROM submission_replays"), async () => {
      await env.DB.prepare("INSERT INTO submission_replays (submission_id, row, sha256) VALUES (?, 0, ?)").bind(deleted.id, sha256).run();
      expect((await remove(other)).status).toBe(204);
    });
    expect((await removeOwn(deleteRequest(deleted), { ...env, DB: linking }, nowS(), deleted.id)).status).toBe(204);
    expect(await storedFiles()).toEqual([]);
    expect(await leftovers()).toEqual({ n: 0 });
  });

  it("an account past its monthly writes keeps its new replays waiting", async () => {
    const sent = await submitted(7);
    await env.DB.prepare("INSERT INTO replay_writes (osu_id, month, puts) VALUES (7, ?, ?)")
      .bind(new Date().toISOString().slice(0, 7), MONTHLY_WRITES)
      .run();
    const refused = await put(sent, 0, file);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "quota" });
    expect(await storedFiles()).toEqual([]);
  });

  it("swapping a play's replay back and forth spends the account's writes", async () => {
    const sent = await submitted(7);
    const other = replayBytes(replayParts({ life: "0|1," }));
    for (const body of [file, other, file, other]) {
      expect((await put(sent, 0, body)).status).toBe(200);
    }
    expect(await env.DB.prepare("SELECT puts FROM replay_writes WHERE osu_id = 7").first()).toEqual({ puts: 4 });
  });

  it("a stored file links past the allowance, since it needs no write", async () => {
    const first = await submitted(7);
    const second = await submitted(7, { made_at: 1_790_000_100 });
    expect((await put(first, 0, file)).status).toBe(200);
    await env.DB.prepare("INSERT INTO replay_writes (osu_id, month, puts) VALUES (7, ?, ?) ON CONFLICT(osu_id, month) DO UPDATE SET puts = excluded.puts")
      .bind(new Date().toISOString().slice(0, 7), MONTHLY_WRITES)
      .run();
    expect((await put(second, 0, file)).status).toBe(200);
  });
  it("uploads sent at the same time stay within the player's 100 MB together", async () => {
    const sent = await submitted(7, { lost: [lostRow(1), lostRow(1)] });
    const other = replayBytes(replayParts({ life: "0|1," }));
    const large = "f".repeat(64);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO replays (sha256, size, created_at, object_key) VALUES (?, ?, 0, 'replays/large')").bind(
        large,
        QUOTA - file.length - other.length + 1,
      ),
      env.DB.prepare("INSERT INTO submission_replays (submission_id, row, sha256) VALUES (?, 5, ?)").bind(sent.id, large),
    ]);
    const crowding = racing(env.DB, (sql) => sql.startsWith("INSERT INTO submission_replays"), async () => {
      expect((await put(sent, 1, other)).status).toBe(200);
    });
    const late = await attach(putRequest(sent, 0, file), { ...env, DB: crowding }, nowS(), sent.id, 0, createExecutionContext());
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "quota" });
    expect(await storedFiles()).toEqual([await hashOf(other)]);
  });
  it("the daily sweep removes what nothing points to and keeps the rest", async () => {
    const sent = await submitted(7);
    const { sha256 } = await (await put(sent, 0, file)).json<{ sha256: string }>();
    const loose = "a".repeat(64);
    await env.DB.prepare("INSERT INTO replays (sha256, size, created_at, object_key) VALUES (?, 3, 0, 'replays/loose/k.osr')").bind(loose).run();
    await env.SUBMISSIONS.put("replays/loose/k.osr", "abc");
    await env.SUBMISSIONS.put("replays/stray/k.osr", "abc");
    await env.SUBMISSIONS.put("submissions/nobody.json.gz", "abc");
    await sweep(env, nowS() + 7200);
    expect(await storedFiles()).toEqual([sha256]);
    expect(await env.DB.prepare("SELECT sha256 FROM replays").all()).toMatchObject({ results: [{ sha256 }] });
    expect((await env.SUBMISSIONS.list({ prefix: "submissions/" })).objects.map((object) => object.key)).toEqual([`submissions/${sent.id}.json.gz`]);
    expect((await served(sha256)).status).toBe(404);
    await publish(sent);
    expect((await served(sha256)).status).toBe(200);
  });

  it("the sweep leaves what was stored within the hour", async () => {
    await env.SUBMISSIONS.put("replays/fresh/k.osr", "abc");
    await env.DB.prepare("INSERT INTO replays (sha256, size, created_at, object_key) VALUES (?, 3, ?, 'replays/fresh/k.osr')").bind("c".repeat(64), nowS()).run();
    await sweep(env, nowS());
    expect(await storedFiles()).toEqual(["fresh"]);
  });

  it("deleting a scan with hundreds of replays removes every one of them", async () => {
    const sent = await submitted(7);
    const hashes = Array.from({ length: 150 }, (_, index) => index.toString(16).padStart(64, "0"));
    await env.DB.batch(
      hashes.flatMap((sha256, index) => [
        env.DB.prepare("INSERT INTO replays (sha256, size, created_at, object_key) VALUES (?, 3, 0, ?)").bind(sha256, `replays/${sha256}/k.osr`),
        env.DB.prepare("INSERT INTO submission_replays (submission_id, row, sha256) VALUES (?, ?, ?)").bind(sent.id, index, sha256),
      ]),
    );
    await Promise.all(hashes.map((sha256) => env.SUBMISSIONS.put(`replays/${sha256}/k.osr`, "abc")));
    expect((await remove(sent)).status).toBe(204);
    expect(await storedFiles()).toEqual([]);
    expect(await leftovers()).toEqual({ n: 0 });
  });
  it("replays are downloaded only from their own address", async () => {
    const sent = await submitted(7);
    await publish(sent);
    const { sha256 } = await (await put(sent, 0, file)).json<{ sha256: string }>();
    const fromSite = await SELF.fetch(`https://api.test/api/v1/replays/${sha256}`, { redirect: "manual" });
    expect(fromSite.status).toBe(301);
    expect(fromSite.headers.get("location")).toBe(`https://replays.test/api/v1/replays/${sha256}`);
    expect((await served(sha256)).status).toBe(200);
  });

  it("the replays address answers nothing but replays", async () => {
    const sent = await submitted(7);
    for (const path of ["/api/v1/submissions", "/api/auth/web-login", "/api/v1/maps"]) {
      expect((await SELF.fetch(`https://replays.test${path}`, { headers: sent.headers })).status, path).toBe(404);
    }
  });
});
