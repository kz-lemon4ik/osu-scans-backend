import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountOf, createSession, saveAccount } from "../src/auth";
import { MAX_BUNDLE, MAX_QUEUED, TERMS_VERSION, startScan } from "../src/browser";
import type { Env } from "../src/env";
import { KEEP_S, PER_SCAN_USD, STALE_S, START_WITHIN_S, bundleKey, claim, expire, finish, giveBack, monthOf, outcomeOf, report, scanCost } from "../src/scanning";
import { bearer, scanOf } from "./helpers";
import { replayBytes, replayParts } from "./osr-builder";

const SITE = "https://site.test";
const nowS = () => Math.floor(Date.now() / 1000);
const bundle = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

async function player(osuId = 7, previous: string[] = ["Old Name"]): Promise<string> {
  await env.LIBRARY.put("library/meta.json", JSON.stringify({ dump: "2026_12_01", maps: 1 }));
  await saveAccount(env.DB, { id: osuId, username: "Synthetic", previous_usernames: previous }, nowS());
  return `__Host-lost_scores_session=${await createSession(env.DB, osuId, "web", nowS())}`;
}

function state(cookie: string): Promise<Response> {
  return SELF.fetch("https://api.test/api/user/browser-scans", { headers: { cookie } });
}

function start(cookie: string, body: Uint8Array = bundle, terms: string | null = TERMS_VERSION, origin = SITE): Promise<Response> {
  const query = terms === null ? "" : `?terms=${terms}`;
  return SELF.fetch(`https://api.test/api/user/browser-scans${query}`, { method: "POST", headers: { cookie, origin }, body });
}

async function scans(): Promise<Record<string, unknown>[]> {
  return (await env.DB.prepare("SELECT * FROM browser_scans ORDER BY created_at, id").all()).results;
}

async function sessionsOf(kind: string): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = ?").bind(kind).first<{ n: number }>())?.n ?? 0;
}

async function submittedBy(osuId: number): Promise<string> {
  const response = await SELF.fetch("https://api.test/api/v1/submissions", {
    method: "POST",
    headers: await bearer(osuId),
    body: JSON.stringify({ app: "7.27.2", formula: "2026.1026.0", scan: scanOf(osuId) }),
  });
  return (await response.json<{ id: string }>()).id;
}

describe("browser scans", () => {
  it("the page learns the names to pick replays by, the terms and the wait", async () => {
    expect((await state("")).status).toBe(401);
    const cookie = await player();
    const answer = await (await state(cookie)).json<Record<string, unknown>>();
    expect(answer).toEqual({ names: ["synthetic", "old name"], terms: TERMS_VERSION, agreed: false, wait: 0, limit: null, retry_after: null, max_bytes: MAX_BUNDLE, scan: null });
  });

  it("a scan login cannot delete or hide scans and pictures, only publish", async () => {
    await player(7);
    const submission = await submittedBy(7);
    const job = await (async () => {
      await start(await player(7));
      return claim(env, "s0", nowS());
    })();
    const headers = { authorization: `Bearer ${job!.token}` };
    expect((await SELF.fetch(`https://api.test/api/v1/submissions/${submission}`, { method: "DELETE", headers })).status).toBe(401);
    expect((await SELF.fetch(`https://api.test/api/v1/submissions/${submission}/unpublish`, { method: "POST", headers })).status).toBe(401);
    expect((await SELF.fetch("https://api.test/api/v1/images", { method: "DELETE", headers })).status).toBe(401);
    expect((await SELF.fetch(`https://api.test/api/v1/submissions/${submission}/publish`, { method: "POST", headers })).status).toBe(200);
  });

  it("an upload without its length is not kept", async () => {
    const cookie = await player();
    const chunked = new ReadableStream({ start: (controller) => (controller.enqueue(bundle), controller.close()) });
    const missing = await startScan(
      new Request(`https://api.test/api/user/browser-scans?terms=${TERMS_VERSION}`, { method: "POST", headers: { cookie, origin: SITE }, body: chunked, duplex: "half" } as RequestInit),
      env,
      nowS(),
      createExecutionContext(),
    );
    expect(missing.status).toBe(411);
    expect((await env.SUBMISSIONS.list({ prefix: "browser/" })).objects).toHaveLength(0);
    expect(await scans()).toEqual([]);
  });

  it("site scans wait until the server has its map library", async () => {
    const cookie = await player();
    await env.LIBRARY.delete("library/meta.json");
    expect(await (await state(cookie)).json()).toMatchObject({ limit: "library" });
    const refused = await start(cookie);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: "library" });
    expect(await scans()).toEqual([]);
  });

  it("a scan from the site is queued once, with the agreement kept", async () => {
    const cookie = await player();
    const app = await bearer(7);
    expect((await SELF.fetch(`https://api.test/api/user/browser-scans?terms=${TERMS_VERSION}`, { method: "POST", headers: { ...app, origin: SITE }, body: bundle })).status).toBe(403);
    expect((await start(cookie, bundle, TERMS_VERSION, "https://evil.test")).status).toBe(403);
    expect((await start(cookie, bundle, null)).status).toBe(400);
    expect((await start(cookie, bundle, "2026-11-20")).status).toBe(400);
    expect((await start(cookie, new TextEncoder().encode("not gzip at all, really"))).status).toBe(400);
    expect((await start(cookie, Uint8Array.from(bundle, (byte, index) => (index === 0 ? 0 : byte)))).status).toBe(400);
    expect((await start(cookie, Uint8Array.from(bundle, (byte, index) => (index === 1 ? 0 : byte)))).status).toBe(400);
    expect(await scans()).toEqual([]);
    const started = await start(cookie);
    expect(started.status).toBe(202);
    const scan = await started.json<Record<string, unknown>>();
    expect(scan).toMatchObject({ state: "queued", place: 1, replays: [], error: null });
    expect(await env.SUBMISSIONS.head(bundleKey(String(scan.id)))).not.toBeNull();
    expect(await env.DB.prepare("SELECT version FROM terms WHERE osu_id = 7").first()).toEqual({ version: TERMS_VERSION });
    const again = await start(cookie);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "scan_running", scan: { id: scan.id } });
    expect((await env.SUBMISSIONS.list({ prefix: "browser/" })).objects).toHaveLength(1);
    const seen = await (await state(cookie)).json<Record<string, unknown>>();
    expect(seen).toMatchObject({ agreed: true, scan: { id: scan.id, state: "queued" } });
    expect((await SELF.fetch(`https://api.test/api/user/browser-scans/${scan.id}`, { headers: { cookie: await player(8) } })).status).toBe(404);
    expect(await (await SELF.fetch(`https://api.test/api/user/browser-scans/${scan.id}`, { headers: { cookie } })).json()).toMatchObject({ id: scan.id });
  });

  it("a scan queued by a racing request leaves no upload behind", async () => {
    const cookie = await player();
    const racing = new Proxy(env.DB, {
      get(target, key) {
        if (key !== "prepare") {
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("COUNT(*) AS count FROM browser_scans")) {
            return statement;
          }
          return {
            first: async () => {
              await target.prepare("INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state) VALUES ('racing-request-xxxxxx', 7, ?, ?, 1, 'queued')").bind(nowS(), TERMS_VERSION).run();
              return statement.first();
            },
          };
        };
      },
    });
    const request = new Request(`https://api.test/api/user/browser-scans?terms=${TERMS_VERSION}`, { method: "POST", headers: { cookie, origin: SITE, "content-length": String(bundle.length) }, body: bundle });
    const answer = await startScan(request, { ...env, DB: racing } as Env, nowS(), createExecutionContext());
    expect(answer.status).toBe(409);
    expect((await env.SUBMISSIONS.list({ prefix: "browser/" })).objects).toHaveLength(0);
    expect((await scans()).map((row) => row.id)).toEqual(["racing-request-xxxxxx"]);
  });

  it("the hourly limit, a full queue and a huge upload are refused before anything is kept", async () => {
    const cookie = await player();
    for (let at = 0; at < 5; at++) {
      await env.DB.prepare("INSERT INTO submission_log (osu_id, at) VALUES (7, ?)").bind(nowS() - 60 * at).run();
    }
    const limited = await start(cookie);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "hourly_limit" });
    await env.DB.prepare("DELETE FROM submission_log").run();
    for (let index = 0; index < MAX_QUEUED; index++) {
      await env.DB.prepare("INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state) VALUES (?, ?, ?, ?, 1, 'queued')").bind(`queued-${index}`, 100 + index, nowS(), TERMS_VERSION).run();
    }
    expect((await start(cookie)).status).toBe(503);
    await env.DB.prepare("DELETE FROM browser_scans").run();
    const huge = await SELF.fetch(`https://api.test/api/user/browser-scans?terms=${TERMS_VERSION}`, {
      method: "POST",
      headers: { cookie, origin: SITE, "content-length": String(MAX_BUNDLE + 1) },
      body: bundle,
    });
    expect(huge.status).toBe(413);
    expect(await scans()).toEqual([]);
    expect((await env.SUBMISSIONS.list({ prefix: "browser/" })).objects).toHaveLength(0);
  });

  it("three scans a day per account count those that ran, and three hundred a day in all", async () => {
    const cookie = await player(7);
    const row = (id: string, osuId: number, state: string, started: number | null) =>
      env.DB.prepare("INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state, started_at) VALUES (?, ?, ?, ?, 1, ?, ?)").bind(id, osuId, nowS() - 600, TERMS_VERSION, state, started).run();
    await row("done-1", 7, "done", nowS() - 500);
    await row("failed-ran", 7, "failed", nowS() - 500);
    await row("failed-unstarted", 7, "failed", null);
    await row("yesterday", 7, "done", null);
    await env.DB.prepare("UPDATE browser_scans SET created_at = created_at - 86400 WHERE id = 'yesterday'").run();
    expect((await (await state(cookie)).json<Record<string, unknown>>()).limit).toBeNull();
    await row("done-2", 7, "done", nowS() - 400);
    const seen = await (await state(cookie)).json<Record<string, number | string>>();
    expect(seen.limit).toBe("daily_limit");
    expect(seen.retry_after).toBeGreaterThan(86_400 - 700);
    const refused = await start(cookie);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "daily_limit" });
    await env.DB.prepare("DELETE FROM browser_scans").run();
    for (let index = 0; index < 300; index++) {
      await row(`other-${index}`, 1000 + index, "done", nowS() - 500);
    }
    const busy = await start(cookie);
    expect(busy.status).toBe(503);
    expect(await busy.json()).toMatchObject({ error: "daily_busy" });
  });

  it("the monthly budget pauses site scans and tells the owner once", async () => {
    const cookie = await player(7);
    await env.DB.prepare("INSERT INTO browser_spend (month, scans, usd) VALUES (?, 500, 2.5)").bind(monthOf(nowS())).run();
    const sent: string[] = [];
    const watched = { ...env, TGBOT: { fetch: async (_url: string, init: RequestInit) => (sent.push(String(init.body)), Response.json({ ok: true })) } } as unknown as Env;
    const ctx = createExecutionContext();
    const request = () => new Request(`https://api.test/api/user/browser-scans?terms=${TERMS_VERSION}`, { method: "POST", headers: { cookie, origin: SITE, "content-length": String(bundle.length) }, body: bundle });
    expect((await startScan(request(), watched, nowS(), ctx)).status).toBe(202);
    await waitOnExecutionContext(ctx);
    expect(sent.join()).toContain("2.50 $ из 3 $");
    await env.DB.prepare("UPDATE browser_scans SET state = 'done'").run();
    await env.DB.prepare("UPDATE browser_spend SET usd = 3.01").run();
    const second = createExecutionContext();
    const paused = await startScan(request(), watched, nowS(), second);
    await waitOnExecutionContext(second);
    expect(paused.status).toBe(503);
    expect(await paused.json()).toMatchObject({ error: "budget" });
    expect(sent.at(-1)).toContain("на паузе");
    const third = createExecutionContext();
    await startScan(request(), watched, nowS(), third);
    await waitOnExecutionContext(third);
    expect(sent).toHaveLength(2);
    expect((await (await state(cookie)).json<Record<string, unknown>>()).limit).toBe("budget");
  });

  it("a finished scan adds a careful cost of its time to the month", async () => {
    expect(scanCost(0)).toBe(PER_SCAN_USD);
    expect(scanCost(60)).toBeGreaterThan(PER_SCAN_USD + 60 * 0.00004);
    await player(7);
    const id = "costed-scan-xxxxxxxxx1";
    await env.DB.prepare("INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state, started_at) VALUES (?, 7, ?, ?, 1, 'running', ?)").bind(id, nowS() - 100, TERMS_VERSION, nowS() - 60).run();
    await finish(env, id, { state: "failed", error: "x" }, nowS());
    await finish(env, id, { state: "failed", error: "x" }, nowS());
    const spend = await env.DB.prepare("SELECT scans, usd FROM browser_spend WHERE month = ?").bind(monthOf(nowS())).first<{ scans: number; usd: number }>();
    expect(spend?.scans).toBe(1);
    expect(spend?.usd).toBeCloseTo(scanCost(60), 6);
  });

  it("a slot takes the oldest scan with a short login that is never renewed", async () => {
    const first = await player(7);
    const second = await player(8);
    const a = await (await start(first)).json<{ id: string }>();
    const b = await (await start(second)).json<{ id: string }>();
    await env.DB.prepare("UPDATE browser_scans SET created_at = created_at - 10 WHERE id = ?").bind(a.id).run();
    const job = await claim(env, "s0", nowS());
    expect(job).toMatchObject({ id: a.id, osu_id: 7, username: "Synthetic", terms: TERMS_VERSION, slot: "s0" });
    expect(await claim(env, "s0", nowS())).toBeNull();
    expect(await sessionsOf("scan")).toBe(1);
    expect(await accountOf(job!.token, env.DB, nowS())).toBe(7);
    const expires = await env.DB.prepare("SELECT expires_at - created_at AS span FROM sessions WHERE kind = 'scan'").first<{ span: number }>();
    expect(expires?.span).toBe(3600);
    expect(await (await state(second)).json()).toMatchObject({ scan: { id: b.id, place: 1 } });
    expect(await report(env, a.id, "maps", 10, 300)).toBe(true);
    expect(await report(env, a.id, "drop table", 1, 2)).toBe(false);
    expect(await (await state(first)).json()).toMatchObject({ scan: { state: "running", stage: "maps", done: 10, total: 300 } });
    await giveBack(env, a.id);
    expect(await sessionsOf("scan")).toBe(0);
    expect(await accountOf(job!.token, env.DB, nowS())).toBeNull();
    expect((await claim(env, "s1", nowS()))?.id).toBe(a.id);
    expect((await claim(env, "s2", nowS()))?.id).toBe(b.id);
    expect(await claim(env, "s3", nowS())).toBeNull();
  });

  it("a finished scan keeps the replays to send and drops its login and upload", async () => {
    const cookie = await player(7);
    const { id } = await (await start(cookie)).json<{ id: string }>();
    const job = await claim(env, "s0", nowS());
    const submission = await submittedBy(7);
    const outcome = outcomeOf({ state: "done", submission_id: submission, replays: [{ row: 2, file: "a b.osr" }] });
    expect(outcome).not.toBeNull();
    expect(await finish(env, id, outcome!, nowS())).toBe(true);
    expect(await finish(env, id, outcome!, nowS())).toBe(false);
    expect(await accountOf(job!.token, env.DB, nowS())).toBeNull();
    expect(await env.SUBMISSIONS.head(bundleKey(id))).toBeNull();
    expect(await (await state(cookie)).json()).toMatchObject({ scan: { id, state: "done", submission_id: submission, replays: [{ row: 2, file: "a b.osr" }] } });
  });

  it("a lazer replay comes back from the box under its hash name", async () => {
    const hash = "c466012f6826d230a7b6ec82911916147d0be7a2bc9f664c9f895621a5cbadd9";
    const outcome = outcomeOf({ state: "done", submission_id: "a".repeat(22), replays: [{ row: 0, file: `${hash}.osr` }] });
    expect(outcome).toEqual({ state: "done", submission_id: "a".repeat(22), replays: [{ row: 0, file: `${hash}.osr` }] });
    expect(outcomeOf({ state: "done", submission_id: "a".repeat(22), replays: [{ row: 0, file: `lazer/${hash}` }] })).toBeNull();
  });

  it("a scan that names someone else's submission or a bad result ends as failed", async () => {
    const cookie = await player(7);
    await saveAccount(env.DB, { id: 9, username: "Other", previous_usernames: [] }, nowS());
    const foreign = await submittedBy(9);
    const { id } = await (await start(cookie)).json<{ id: string }>();
    await claim(env, "s0", nowS());
    for (const bad of [null, {}, { state: "done", submission_id: "short", replays: [] }, { state: "done", submission_id: foreign, replays: [{ row: 1, file: "../x.osr" }] }, { state: "done", submission_id: foreign, replays: [{ row: -1, file: "x.osr" }] }]) {
      expect(outcomeOf(bad)).toBeNull();
    }
    expect(outcomeOf({ state: "failed", error: "x".repeat(1000) })).toEqual({ state: "failed", error: "x".repeat(300) });
    await finish(env, id, outcomeOf({ state: "done", submission_id: foreign, replays: [] })!, nowS());
    expect(await (await state(cookie)).json()).toMatchObject({ scan: { state: "failed", error: "The scan was not saved", submission_id: null } });
  });

  it("stuck, unstarted and old scans are cleared", async () => {
    const cookie = await player(7);
    const { id } = await (await start(cookie)).json<{ id: string }>();
    await claim(env, "s0", nowS() - STALE_S - 5);
    await env.DB.prepare("INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state) VALUES ('waiting', 8, ?, ?, 1, 'queued')").bind(nowS() - START_WITHIN_S - 5, TERMS_VERSION).run();
    await env.DB.prepare("INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state) VALUES ('old', 9, ?, ?, 1, 'done')").bind(nowS() - KEEP_S - 5, TERMS_VERSION).run();
    await expire(env, nowS());
    const left = await scans();
    expect(left.map((row) => [row.id, row.state, row.error])).toEqual([
      ["waiting", "failed", "The scan did not start in time"],
      [id, "failed", "The scan took too long"],
    ]);
    expect(await sessionsOf("scan")).toBe(0);
    expect((await env.SUBMISSIONS.list({ prefix: "browser/" })).objects).toHaveLength(0);
  });

  it("the site sends replays of its own scan with the login cookie", async () => {
    const cookie = await player(7, []);
    const submission = await submittedBy(7);
    const file = replayBytes(replayParts());
    const put = (headers: Record<string, string>) => SELF.fetch(`https://api.test/api/user/submissions/${submission}/replays/0`, { method: "PUT", headers, body: file });
    expect((await put({ cookie })).status).toBe(403);
    expect((await put({ cookie, origin: SITE, ...(await bearer(7)) })).status).toBe(403);
    expect((await put({ cookie: await player(8), origin: SITE })).status).toBe(404);
    const sent = await put({ cookie, origin: SITE });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toHaveProperty("sha256");
    await env.DB.prepare("INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state, submission_id, replays) VALUES ('scan-with-replays-xx', 7, ?, ?, 1, 'done', ?, ?)")
      .bind(nowS(), TERMS_VERSION, submission, JSON.stringify([{ row: 0, file: "a.osr" }, { row: 1, file: "b.osr" }]))
      .run();
    expect(await (await state(cookie)).json()).toMatchObject({ scan: { replays: [{ row: 0 }, { row: 1 }], sent: [0] } });
  });
});
