import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { admin } from "../src/admin";
import { createSession, saveAccount } from "../src/auth";
import { bearer, relay, scanOf, storeScan, webpPicture } from "./helpers";

const ADMIN = 9901;
const SITE = "https://site.test";
const nowS = () => Math.floor(Date.now() / 1000);

async function cookie(osuId: number): Promise<string> {
  await saveAccount(env.DB, { id: osuId, username: `Player${osuId}`, previous_usernames: [] }, nowS());
  return `__Host-lost_scores_session=${await createSession(env.DB, osuId, "web", nowS())}`;
}

async function published(osuId: number): Promise<string> {
  await saveAccount(env.DB, { id: osuId, username: `Player${osuId}`, previous_usernames: [] }, nowS());
  const headers = await bearer(osuId);
  const sent = await SELF.fetch("https://api.test/api/v1/submissions", {
    method: "POST",
    headers,
    body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanOf(osuId) }),
  });
  const { id } = await sent.json<{ id: string }>();
  await SELF.fetch(`https://api.test/api/v1/submissions/${id}/publish`, { method: "POST", headers });
  return id;
}

async function hallIds(): Promise<number[]> {
  const hall = await (await SELF.fetch("https://api.test/api/submissions/list")).json<{ rows: { user_id: number }[] }>();
  return hall.rows.map((row) => row.user_id);
}

describe("admin panel", () => {
  it("only exposes live Restore statistics to a signed-in web admin", async () => {
    const read = (headers: Record<string, string>) => SELF.fetch("https://api.test/api/admin/restore", { headers });
    expect((await read({})).status).toBe(404);
    expect((await read(await bearer(ADMIN))).status).toBe(404);
    expect((await read({ cookie: await cookie(7) })).status).toBe(404);
    const result = await read({ cookie: await cookie(ADMIN) });
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.json()).toMatchObject({
      active: 0, waiting: 0, searches: [], calls: 0, rate: 60, per_minute: 45,
      minute: { ok: 0, waits: 0 }, today: { lists: 0, finished: 0, submitted: 0 },
    });
  });

  it("only accepts explicit structured reports and leaves identity out of the admin log", async () => {
    const data = { version: "7.27.2", system: "linux", stages: ["songs", "maps"], error: "network" };
    const send = (headers: Record<string, string>, extra = {}) => SELF.fetch("https://api.test/api/v1/scan-reports", {
      method: "POST", headers, body: JSON.stringify({ ...data, ...extra }),
    });
    const web = { cookie: await cookie(11), origin: SITE };
    const app = await bearer(7);
    expect((await send({ origin: SITE })).status).toBe(401);
    expect((await send({ ...web, origin: "https://other.test" })).status).toBe(403);
    for (const bad of [{ system: "Player7" }, { log: "secret" }, { stages: ["/games/osu!/Songs/sample.osu"] }, { error: "a".repeat(900) }, { version: "token" }]) {
      expect((await send(app, bad)).status).toBe(400);
    }
    expect((await send(app)).status).toBe(200);
    expect((await send(app)).status).toBe(429);
    expect((await send(web)).status).toBe(200);
    const read = async (id: number) => SELF.fetch("https://api.test/api/admin/log", { headers: { cookie: await cookie(id) } });
    expect((await read(11)).status).toBe(404);
    const rows = await (await read(ADMIN)).json<{ detail: string; osu_id: null; username: null }[]>();
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.osu_id === null && r.username === null)).toBe(true);
    expect(rows.map((r) => r.detail).sort()).toEqual(["Desktop", "Web"].map((kind) => kind + " · 7.27.2 · linux · songs → maps · network"));
  });

  it("does not exist for guests, other players or the program's tokens", async () => {
    const other = await cookie(5);
    const app = await bearer(ADMIN);
    const appToken = app.authorization.slice("Bearer ".length);
    const web = await cookie(ADMIN);
    for (const headers of [{}, { cookie: other }, app, { cookie: `__Host-lost_scores_session=${appToken}` }, { cookie: web, ...app }]) {
      for (const path of ["me", "scans", "log", "scans/abcdefgh"]) {
        expect((await SELF.fetch(`https://api.test/api/admin/${path}`, { headers })).status, path).toBe(404);
      }
    }
  });

  it("lists published scans with their check and changes nothing without the site's origin", async () => {
    const id = await published(11);
    const admin = await cookie(ADMIN);
    const me = await SELF.fetch("https://api.test/api/admin/me", { headers: { cookie: admin } });
    expect(await me.json()).toEqual({ admin: true, osu_id: ADMIN, flagged_waiting: 0 });
    const list = await (await SELF.fetch("https://api.test/api/admin/scans?view=waiting", { headers: { cookie: admin } })).json<{
      summary: { published: number; waiting: number };
      rows: { id: string; username: string; status: string; verdict: string | null }[];
    }>();
    expect(list.summary).toMatchObject({ published: 1, waiting: 1 });
    expect(list.rows.map((row) => [row.id, row.username, row.status, row.verdict])).toEqual([[id, "Player11", "unverified", null]]);
    const forged = await SELF.fetch(`https://api.test/api/admin/scans/${id}/status`, {
      method: "POST",
      headers: { cookie: admin, origin: "https://evil.test", "content-type": "application/json" },
      body: JSON.stringify({ status: "hidden" }),
    });
    expect(forged.status).toBe(403);
    expect(await hallIds()).toEqual([11]);
  });

  it("counts the flagged scans that wait for a decision, in the menu and the panel", async () => {
    const waiting = await published(12);
    const failed = await published(13);
    const decided = await published(14);
    await env.DB.batch([
      env.DB.prepare("UPDATE checks SET verdict = 'flagged', notes = '[]', attempts = 1 WHERE submission_id IN (?, ?)").bind(waiting, decided),
      env.DB.prepare("UPDATE checks SET verdict = 'failed', notes = '[]', attempts = 5 WHERE submission_id = ?").bind(failed),
      env.DB.prepare("UPDATE submissions SET status = 'hidden' WHERE id = ?").bind(decided),
    ]);
    const admin = await cookie(ADMIN);
    const counts = async () => [
      (await (await SELF.fetch("https://api.test/api/admin/me", { headers: { cookie: admin } })).json<{ flagged_waiting: number }>()).flagged_waiting,
      (await (await SELF.fetch("https://api.test/api/admin/scans", { headers: { cookie: admin } })).json<{ summary: { flagged_waiting: number } }>()).summary
        .flagged_waiting,
    ];
    expect(await counts()).toEqual([2, 2]);
    const answer = await SELF.fetch(`https://api.test/api/admin/scans/${waiting}/status`, {
      method: "POST",
      headers: { cookie: admin, origin: SITE, "content-type": "application/json" },
      body: JSON.stringify({ status: "verified" }),
    });
    expect(answer.status).toBe(200);
    expect(await counts()).toEqual([1, 1]);
  });

  it("hides a scan from the Hall, brings it back for a new check and keeps a log", async () => {
    const id = await published(12);
    await env.DB.prepare("UPDATE checks SET verdict = 'flagged', notes = '[]', attempts = 1 WHERE submission_id = ?").bind(id).run();
    const admin = await cookie(ADMIN);
    const post = (path: string, body?: unknown) =>
      SELF.fetch(`https://api.test/api/admin/scans/${id}/${path}`, {
        method: "POST",
        headers: { cookie: admin, origin: SITE, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    expect((await post("status", { status: "nonsense" })).status).toBe(400);
    expect((await post("status", { status: "hidden" })).status).toBe(200);
    expect(await hallIds()).toEqual([]);
    const flagged = await (await SELF.fetch("https://api.test/api/admin/scans?view=hidden", { headers: { cookie: admin } })).json<{ rows: { id: string }[] }>();
    expect(flagged.rows.map((row) => row.id)).toEqual([id]);
    expect((await post("status", { status: "unverified" })).status).toBe(200);
    expect(await hallIds()).toEqual([12]);
    const check = await env.DB.prepare("SELECT verdict, attempts FROM checks WHERE submission_id = ?").bind(id).first();
    expect(check).toEqual({ verdict: null, attempts: 0 });
    await env.DB.prepare("INSERT INTO submission_replays (submission_id, row, sha256) VALUES (?, 0, ?)").bind(id, "b".repeat(64)).run();
    expect(await (await post("replays")).json()).toEqual({ id, removed: 1 });
    expect((await post("recheck")).status).toBe(200);
    const detail = await (await SELF.fetch(`https://api.test/api/admin/scans/${id}`, { headers: { cookie: admin } })).json<{ status: string; replays: number }>();
    expect(detail).toMatchObject({ status: "unverified", replays: 0 });
    const log = await (await SELF.fetch("https://api.test/api/admin/log", { headers: { cookie: admin } })).json<{ action: string; detail: string | null }[]>();
    expect(log.map((entry) => [entry.action, entry.detail])).toEqual([
      ["recheck", null],
      ["replays", null],
      ["status", "hidden -> unverified"],
      ["status", "unverified -> hidden"],
    ]);
  });

  it("sends a test notice to Telegram for an admin and keeps it in the log", async () => {
    const session = await cookie(ADMIN);
    const relayed = relay();
    const url = new URL("https://api.test/api/admin/notify");
    const answer = await admin(new Request(url, { method: "POST", headers: { cookie: session, origin: SITE } }), relayed.env, nowS(), "notify", url);
    expect(await answer.json()).toEqual({ sent: true });
    expect(relayed.texts).toEqual([expect.stringContaining("тестовая тревога")]);
    const log = await (await SELF.fetch("https://api.test/api/admin/log", { headers: { cookie: session } })).json<{ action: string; detail: string }[]>();
    expect(log[0]).toMatchObject({ action: "notify", detail: "sent" });
  });

  it("says when the test notice did not reach Telegram", async () => {
    const session = await cookie(ADMIN);
    const relayed = relay(false);
    const url = new URL("https://api.test/api/admin/notify");
    const answer = await admin(new Request(url, { method: "POST", headers: { cookie: session, origin: SITE } }), relayed.env, nowS(), "notify", url);
    expect(await answer.json()).toEqual({ sent: false });
    const log = await (await SELF.fetch("https://api.test/api/admin/log", { headers: { cookie: session } })).json<{ action: string; detail: string }[]>();
    expect(log[0]).toMatchObject({ action: "notify", detail: "failed" });
  });

  it("lists everyone who logged in, last seen first, with their scans and live logins", async () => {
    const now = nowS();
    const session = await cookie(ADMIN);
    await saveAccount(env.DB, { id: 11, username: "Program", previous_usernames: [] }, now);
    const app = await bearer(11);
    await SELF.fetch("https://api.test/api/v1/submissions", {
      method: "POST",
      headers: app,
      body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanOf(11) }),
    });
    await saveAccount(env.DB, { id: 12, username: "Gone", previous_usernames: [] }, now);
    await env.DB.batch([
      env.DB.prepare("UPDATE accounts SET seen_at = ? WHERE osu_id = 11").bind(now - 100),
      env.DB.prepare("UPDATE accounts SET created_at = ?, seen_at = ? WHERE osu_id = 12").bind(now - 3 * 86_400, now - 2 * 86_400),
    ]);
    const answer = await SELF.fetch("https://api.test/api/admin/accounts", { headers: { cookie: session } });
    expect(answer.status).toBe(200);
    const body = await answer.json<{ summary: Record<string, number>; total: number; rows: Record<string, unknown>[] }>();
    expect(body.summary).toEqual({ accounts: 3, new_day: 2, seen_day: 2 });
    expect(body.total).toBe(3);
    expect(body.rows.map((row) => [row.username, row.scans, row.published, row.app, row.web])).toEqual([
      ["Player9901", 0, 0, false, true],
      ["Program", 1, 0, true, false],
      ["Gone", 0, 0, false, false],
    ]);
    expect(body.rows[2]).toMatchObject({ osu_id: 12, created_at: now - 3 * 86_400, seen_at: now - 2 * 86_400 });
    const stranger = await SELF.fetch("https://api.test/api/admin/accounts", { headers: { cookie: await cookie(5) } });
    expect(stranger.status).toBe(404);
  });

  it("sums up the site in one overview, lists the scans made on the site and opens one account", async () => {
    const headers = { cookie: await cookie(ADMIN) };
    await saveAccount(env.DB, { id: 21, username: "Browser", previous_usernames: [] }, nowS());
    const month = new Date(nowS() * 1000).toISOString().slice(0, 7);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state, started_at, finished_at, stage) VALUES ('scan-done-1', 21, ?, '2026-12-01', 1000, 'done', ?, ?, 'done')",
      ).bind(nowS() - 600, nowS() - 500, nowS() - 380),
      env.DB.prepare("INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state) VALUES ('scan-queued-1', 21, ?, '2026-12-01', 2000, 'queued')").bind(nowS() - 60),
      env.DB.prepare("INSERT INTO browser_spend (month, scans, usd) VALUES (?, 1, 0.012)").bind(month),
    ]);
    const overview = await (await SELF.fetch("https://api.test/api/admin/overview", { headers })).json<Record<string, Record<string, number>>>();
    expect(overview.accounts).toMatchObject({ total: 2, new_day: 2, seen_day: 2 });
    expect(overview.site).toMatchObject({ day: 2, failed_day: 0, queued: 1, running: 0, month_scans: 1, month_usd: 0.012 });
    expect(overview.site.daily).toBeGreaterThan(0);
    expect(overview.storage.budget).toBeGreaterThan(0);
    const list = await (await SELF.fetch("https://api.test/api/admin/site-scans", { headers })).json<{ total: number; rows: Record<string, unknown>[] }>();
    expect(list.total).toBe(2);
    expect(list.rows.map((row) => [row.id, row.username, row.state])).toEqual([
      ["scan-queued-1", "Browser", "queued"],
      ["scan-done-1", "Browser", "done"],
    ]);
    expect(list.rows[0].usd).toBeNull();
    expect(list.rows[1].usd).toBeGreaterThan(0);
    const one = await (await SELF.fetch("https://api.test/api/admin/accounts/21", { headers })).json<Record<string, unknown>>();
    expect(one.account).toMatchObject({ osu_id: 21, username: "Browser" });
    expect(one.site_scans).toHaveLength(2);
    expect(one.scans).toEqual([]);
    expect(one.files).toMatchObject({ pictures: 0, pictures_blocked: false, replay_files: 0, replay_bytes: 0 });
    expect((await SELF.fetch("https://api.test/api/admin/accounts/999", { headers })).status).toBe(404);
    const stranger = { cookie: await cookie(5) };
    for (const path of ["overview", "site-scans", "accounts/21"]) {
      expect((await SELF.fetch(`https://api.test/api/admin/${path}`, { headers: stranger })).status, path).toBe(404);
    }
  });

  it("removes a player's pictures and stops new ones until the block is lifted", async () => {
    const session = await cookie(ADMIN);
    await saveAccount(env.DB, { id: 21, username: "Pictured", previous_usernames: [] }, nowS());
    await storeScan(21);
    const player = await bearer(21);
    const upload = () => SELF.fetch("https://api.test/api/v1/images/badge", { method: "PUT", headers: player, body: webpPicture(100, 100) });
    const pictures = async () => (await (await SELF.fetch("https://api.test/api/v1/images/21")).json<{ images: unknown[] }>()).images.length;
    const act = (action: string, headers: Record<string, string> = { cookie: session, origin: SITE }) =>
      SELF.fetch(`https://api.test/api/admin/pictures/21/${action}`, { method: "POST", headers });
    expect((await upload()).status).toBe(200);
    expect((await act("block", { cookie: session, origin: "https://elsewhere.test" })).status).toBe(403);
    expect((await act("block", { cookie: await cookie(5), origin: SITE })).status).toBe(404);
    expect(await pictures()).toBe(1);
    expect(await (await act("block")).json()).toEqual({ osu_id: 21, blocked: true, removed: 1 });
    expect(await pictures()).toBe(0);
    const refused = await upload();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "pictures_blocked" });
    const listed = await (await SELF.fetch("https://api.test/api/admin/accounts", { headers: { cookie: session } })).json<{ rows: Record<string, unknown>[] }>();
    expect(listed.rows.find((row) => row.osu_id === 21)).toMatchObject({ pictures: 0, pictures_blocked: true });
    expect(await (await act("unblock")).json()).toEqual({ osu_id: 21, blocked: false });
    expect((await upload()).status).toBe(200);
    expect(await (await act("remove")).json()).toEqual({ osu_id: 21, removed: 1 });
    expect(await pictures()).toBe(0);
    const log = await (await SELF.fetch("https://api.test/api/admin/log", { headers: { cookie: session } })).json<{ action: string; detail: string }[]>();
    expect(log.slice(0, 3).map((entry) => [entry.action, entry.detail])).toEqual([
      ["pictures_remove", "player 21, 1 removed"],
      ["pictures_unblock", "player 21"],
      ["pictures_block", "player 21, 1 removed"],
    ]);
  });

  it("sends no test notice without the site's origin or for another player", async () => {
    const relayed = relay();
    const url = new URL("https://api.test/api/admin/notify");
    const foreign = await admin(new Request(url, { method: "POST", headers: { cookie: await cookie(ADMIN) } }), relayed.env, nowS(), "notify", url);
    expect(foreign.status).toBe(403);
    const player = await admin(new Request(url, { method: "POST", headers: { cookie: await cookie(1234), origin: SITE } }), relayed.env, nowS(), "notify", url);
    expect(player.status).toBe(404);
    expect(relayed.texts).toEqual([]);
  });
});
