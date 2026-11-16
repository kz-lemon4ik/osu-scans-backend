import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { saveAccount } from "../src/auth";
import { bearer, lostRow, scanOf } from "./helpers";
import { replayBytes, replayParts } from "./osr-builder";

interface Sent {
  id: string;
  headers: Record<string, string>;
}

async function submitted(osuId = 7, overrides: Record<string, unknown> = {}): Promise<Sent> {
  await saveAccount(env.DB, { id: osuId, username: "Synthetic", previous_usernames: [] }, Math.floor(Date.now() / 1000));
  await env.DB.prepare("UPDATE submission_clock SET last_at = last_at - 7200 WHERE osu_id = ?").bind(osuId).run();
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
  return SELF.fetch(`https://api.test/api/v1/replays/${sha256}`);
}

async function hashOf(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function storedFiles(): Promise<string[]> {
  return (await env.SUBMISSIONS.list({ prefix: "replays/" })).objects.map((object) => object.key);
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
    expect(await storedFiles()).toEqual([`replays/${sha256}.osr`]);
    const stored = await env.SUBMISSIONS.get(`replays/${sha256}.osr`);
    expect(new Uint8Array(await (stored as R2ObjectBody).arrayBuffer())).toEqual(file);
    expect(await env.DB.prepare("SELECT sha256, size FROM replays").all()).toMatchObject({ results: [{ sha256, size: file.length }] });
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

  it("only the owner attaches replays, to plays the scan holds, within the size limit", async () => {
    const sent = await submitted(7);
    expect((await put({ id: sent.id, headers: await bearer(8) }, 0, file)).status).toBe(404);
    expect((await put({ id: sent.id, headers: {} }, 0, file)).status).toBe(401);
    expect((await put(sent, 2, file)).status).toBe(404);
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
    expect(await storedFiles()).toEqual([`replays/${sha256}.osr`]);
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
    expect(await storedFiles()).toEqual([`replays/${replaced.sha256}.osr`]);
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
});
