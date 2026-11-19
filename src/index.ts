import type { Env } from "./env";
import { type GateAnswer, gateOf } from "./gate";
import { accountOf, bearerOf } from "./auth";
import { MAX_BODY, lookUp, mapsBody, parseMapsRequest, readLimited } from "./maps";
import { callback, logout, preflight, redeem, startAppLogin, startLogin, whoAmI } from "./login";
import { reportStalled, runChecks } from "./checks";
import { attach, serve } from "./replays";
import { listOwn, ownOnSite, removeOwn, setVisibility, submit } from "./submissions";
import { one, ownForSite, pageOf, player, table } from "./hall";
import { fillPlays, plays } from "./plays";
import { checkProgress, progressPage, trackProgress } from "./fixes";
import { release } from "./releases";
import { admin } from "./admin";
import { checkFormula } from "./formula";
import { DAILY, sweep } from "./sweep";

export { OsuGate } from "./gate";

const USERNAME = /^[A-Za-z0-9 _\-[\]]{1,32}$/;
const DIGITS = /^\d{1,10}$/;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

type Route = { kind: "player"; path: string } | { kind: "bad" } | { kind: "none" };

function playerRoute(url: URL): Route {
  const params = url.searchParams;
  const keys = [...params.keys()].sort().join(",");
  const user = url.pathname.match(/^\/api\/v1\/osu\/users\/([^/]+)\/osu$/);
  if (user) {
    let value: string;
    try {
      value = decodeURIComponent(user[1]);
    } catch {
      return { kind: "bad" };
    }
    if (keys === "key" && params.get("key") === "id" && DIGITS.test(value)) {
      return { kind: "player", path: `/users/${value}/osu?key=id` };
    }
    if (keys === "key" && params.get("key") === "username" && USERNAME.test(value)) {
      return { kind: "player", path: `/users/${encodeURIComponent(value)}/osu?key=username` };
    }
    return { kind: "bad" };
  }
  const best = url.pathname.match(/^\/api\/v1\/osu\/users\/([^/]+)\/scores\/best$/);
  if (best) {
    const offset = params.get("offset");
    if (
      DIGITS.test(best[1]) &&
      keys === "limit,mode,offset" &&
      params.get("mode") === "osu" &&
      params.get("limit") === "100" &&
      (offset === "0" || offset === "100")
    ) {
      return { kind: "player", path: `/users/${best[1]}/scores/best?mode=osu&limit=100&offset=${offset}` };
    }
    return { kind: "bad" };
  }
  return { kind: "none" };
}

function answer(result: GateAnswer): Response {
  switch (result.kind) {
    case "ok":
      return new Response(result.body, { status: result.status, headers: { "content-type": "application/json" } });
    case "busy":
      return json({ retry_after: result.retryAfter }, 429, { "retry-after": String(result.retryAfter) });
    case "busy_today":
      return json({ error: "busy_today" }, 503);
    case "unavailable":
      return json({ error: "osu_unavailable" }, 502);
  }
}

async function maps(request: Request, env: Env, gate: DurableObjectStub<import("./gate").OsuGate>, source: string): Promise<Response> {
  const text = await readLimited(request, MAX_BODY);
  const parsed = text === null ? null : parseMapsRequest(text);
  if (!parsed) {
    return json({ error: "bad_request" }, 400);
  }
  const lookup = await lookUp(env.DB, parsed, Math.floor(Date.now() / 1000));
  lookup.missingIds.push(...parsed.oddIds);
  lookup.missingMd5s.push(...parsed.oddMd5s);
  let retryAfter: number | null = null;
  if (lookup.pendingIds.length > 0 || lookup.pendingMd5s.length > 0) {
    const queued = await gate.enqueue(source, lookup.pendingIds, lookup.pendingMd5s);
    if (queued.kind === "busy_today") {
      return json({ error: "busy_today" }, 503);
    }
    const after = await lookUp(
      env.DB,
      { ids: lookup.pendingIds, md5s: lookup.pendingMd5s, oddIds: [], oddMd5s: [] },
      Math.floor(Date.now() / 1000),
    );
    lookup.bodies.push(...after.bodies);
    lookup.missingIds.push(...after.missingIds);
    lookup.missingMd5s.push(...after.missingMd5s);
    lookup.pendingIds = after.pendingIds;
    lookup.pendingMd5s = after.pendingMd5s;
    retryAfter = after.pendingIds.length > 0 || after.pendingMd5s.length > 0 ? queued.retryAfter : null;
  }
  return new Response(mapsBody(lookup, retryAfter), { headers: { "content-type": "application/json" } });
}

async function accountSource(request: Request, env: Env, nowS: number): Promise<string | null> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  return osuId === null ? null : `acct:${osuId}`;
}

function loginRequired(): Response {
  return json({ error: "login_required" }, 401);
}

async function runAll(jobs: Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(jobs)).filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed.length > 0) {
    throw new AggregateError(failed.map((result) => result.reason), "scheduled jobs failed");
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const nowS = Math.floor(Date.now() / 1000);
    const file = url.pathname.match(/^\/api\/v1\/replays\/([0-9a-f]{64})$/);
    const replays = env.REPLAYS_ORIGIN ? new URL(env.REPLAYS_ORIGIN) : null;
    if (replays && url.host === replays.host) {
      return file && request.method === "GET" ? serve(env, file[1]) : json({ error: "not_found" }, 404);
    }
    if (replays && file) {
      return Response.redirect(`${replays.origin}${url.pathname}`, 301);
    }
    if (url.pathname.startsWith("/api/admin/")) {
      return admin(request, env, nowS, url.pathname.slice("/api/admin/".length), url);
    }
    if (url.pathname.startsWith("/dl/")) {
      return release(request, env, url.pathname.slice("/dl/".length));
    }
    if (url.pathname === "/api/auth/web-login") {
      return request.method === "GET" ? startLogin(env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (url.pathname === "/api/auth/callback") {
      return request.method === "GET" ? callback(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (url.pathname === "/api/v1/auth/start") {
      return request.method === "GET" ? startAppLogin(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (url.pathname === "/api/v1/auth/token") {
      return request.method === "POST" ? redeem(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    }
    if (url.pathname === "/api/v1/submissions") {
      if (request.method === "POST") {
        return submit(request, env, nowS, ctx);
      }
      return request.method === "GET" ? listOwn(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
    }
    if (url.pathname === "/api/submissions/list") {
      return request.method === "GET" ? table(env, url) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (url.pathname === "/api/plays") {
      return request.method === "GET" ? plays(env, url) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (url.pathname === "/api/user/submissions") {
      return request.method === "GET" ? ownForSite(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    const mine = url.pathname.match(/^\/api\/user\/submissions\/([A-Za-z0-9_-]{22})(\/unpublish)?$/);
    if (mine) {
      const [, id, unpublish] = mine;
      if (unpublish) {
        return request.method === "POST" ? ownOnSite(request, env, nowS, id, "unpublish") : json({ error: "method_not_allowed" }, 405, { allow: "POST" });
      }
      return request.method === "DELETE" ? ownOnSite(request, env, nowS, id, "delete") : json({ error: "method_not_allowed" }, 405, { allow: "DELETE" });
    }
    const single = url.pathname.match(/^\/api\/submission\/([A-Za-z0-9_-]{22})$/);
    if (single) {
      return request.method === "GET" ? one(request, env, nowS, single[1], pageOf(url)) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    const progress = url.pathname.match(/^\/api\/v1\/progress\/(\d{1,10})$/);
    if (progress) {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      }
      const cached = await caches.default.match(request);
      if (cached) {
        return cached;
      }
      const answer = await progressPage(env, Number(progress[1]), Number(url.searchParams.get("offset") ?? "0"), Number(url.searchParams.get("limit") ?? "20"));
      if (answer.status === 200) {
        await caches.default.put(request, answer.clone());
      }
      return answer;
    }
    const page = url.pathname.match(/^\/api\/submissions\/([^/]+)$/);
    if (page) {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      }
      let identifier: string;
      try {
        identifier = decodeURIComponent(page[1]);
      } catch {
        return json({ error: "not_found" }, 404);
      }
      return USERNAME.test(identifier) ? player(env, identifier, pageOf(url)) : json({ error: "not_found" }, 404);
    }
    const replay = url.pathname.match(/^\/api\/v1\/submissions\/([A-Za-z0-9_-]{22})\/replays\/(\d{1,5})$/);
    if (replay) {
      return request.method === "PUT" ? attach(request, env, nowS, replay[1], Number(replay[2]), ctx) : json({ error: "method_not_allowed" }, 405, { allow: "PUT" });
    }
    if (file) {
      return request.method === "GET" ? serve(env, file[1]) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    const owned = url.pathname.match(/^\/api\/v1\/submissions\/([A-Za-z0-9_-]{22})(?:\/(publish|unpublish))?$/);
    if (owned) {
      const [, id, action] = owned;
      if (action) {
        return request.method === "POST"
          ? setVisibility(request, env, nowS, id, action === "publish" ? "public" : "private")
          : json({ error: "method_not_allowed" }, 405, { allow: "POST" });
      }
      return request.method === "DELETE" ? removeOwn(request, env, nowS, id) : json({ error: "method_not_allowed" }, 405, { allow: "DELETE" });
    }
    if (url.pathname === "/api/user/me") {
      if (request.method === "OPTIONS") {
        return preflight(request, env);
      }
      return request.method === "GET" ? whoAmI(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (url.pathname === "/api/auth/logout") {
      if (request.method === "OPTIONS") {
        return preflight(request, env);
      }
      return request.method === "POST" ? logout(request, env) : json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    }
    const gate = gateOf(env);
    if (url.pathname === "/api/v1/status") {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      }
      return json({ queue: await gate.stats(), rate_per_minute: Number(env.OSU_RATE_PER_MINUTE) });
    }
    if (url.pathname === "/api/v1/maps") {
      if (request.method !== "POST") {
        return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
      }
      const source = await accountSource(request, env, nowS);
      return source === null ? loginRequired() : maps(request, env, gate, source);
    }
    const route = playerRoute(url);
    if (route.kind === "none") {
      return json({ error: "not_found" }, 404);
    }
    if (request.method !== "GET") {
      return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    const source = await accountSource(request, env, nowS);
    if (source === null) {
      return loginRequired();
    }
    if (route.kind === "bad") {
      return json({ error: "bad_request" }, 400);
    }
    return answer(await gate.player(route.path, source));
  },

  async scheduled(controller, env, ctx): Promise<void> {
    const nowS = Math.floor(Date.now() / 1000);
    ctx.waitUntil(
      runAll(
        controller.cron === DAILY
          ? [sweep(env, nowS), reportStalled(env, nowS), checkFormula(env, nowS)]
          : [runChecks(env, nowS), fillPlays(env, nowS), trackProgress(env, nowS).then(() => checkProgress(env, nowS))],
      ),
    );
  },
} satisfies ExportedHandler<Env>;
