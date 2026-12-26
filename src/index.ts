import type { Env } from "./env";
import { type GateAnswer, gateOf } from "./gate";
import { accountOf, bearerOf } from "./auth";
import { MAX_BODY, lookUp, mapsBody, parseMapsRequest, readLimited } from "./maps";
import { callback, logout, preflight, redeem, startAppLogin, startLogin, whoAmI } from "./login";
import { reportStalled, runChecks } from "./checks";
import { attach, attachOnSite, serve } from "./replays";
import { oneScan, scanState, startScan } from "./browser";
import { KINDS, type Kind, listPictures, putPicture, removeFromApp, removeFromSite, servePicture } from "./images";
import { listOwn, ownOnSite, removeOwn, setVisibility, submit } from "./submissions";
import { one, ownForSite, pageOf, player, table } from "./hall";
import { fillPlays, plays } from "./plays";
import { fillTops } from "./tops";
import { checkProgress, progressPage, trackProgress } from "./fixes";
import { release } from "./releases";
import { admin } from "./admin";
import { scanReport } from "./reports";
import { checkFormula } from "./formula";
import { agree } from "./terms";
import { DAILY, sweep } from "./sweep";
import { crawlCatalog } from "./catalog";
import { expire } from "./scanning";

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
      { ids: lookup.pendingIds, md5s: lookup.pendingMd5s, oddIds: [], oddMd5s: [], names: false },
      Math.floor(Date.now() / 1000),
    );
    lookup.bodies.push(...after.bodies);
    lookup.missingIds.push(...after.missingIds);
    lookup.missingMd5s.push(...after.missingMd5s);
    lookup.pendingIds = after.pendingIds;
    lookup.pendingMd5s = after.pendingMd5s;
    retryAfter = after.pendingIds.length > 0 || after.pendingMd5s.length > 0 ? queued.retryAfter : null;
  }
  return new Response(mapsBody(lookup, retryAfter, parsed.names), { headers: { "content-type": "application/json" } });
}

async function accountSource(request: Request, env: Env, nowS: number): Promise<string | null> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  return osuId === null ? null : `acct:${osuId}`;
}

function loginRequired(): Response {
  return json({ error: "login_required" }, 401);
}

async function runAll(...stages: (() => Promise<unknown>)[][]): Promise<void> {
  const failed: unknown[] = [];
  for (const stage of stages) {
    const results = await Promise.allSettled(stage.map((job) => job()));
    failed.push(...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])));
  }
  if (failed.length > 0) {
    throw new AggregateError(failed, "scheduled jobs failed");
  }
}

function moved(request: Request, env: Env, url: URL): Response | null {
  const reads = request.method === "GET" || request.method === "HEAD";
  const goTo = (site: string) => new Response(null, { status: 301, headers: { location: `${new URL(site).origin}${url.pathname}${url.search}` } });
  if (env.REPLAYS_ORIGIN && url.host === env.REPLAYS_MOVED_FROM) {
    return reads ? goTo(env.REPLAYS_ORIGIN) : json({ error: "not_found" }, 404);
  }
  return url.host === env.MOVED_FROM && reads && !request.headers.has("authorization") ? goTo(env.SITE_URL) : null;
}

const KIND_GROUP = `(${KINDS.join("|")})`;
const PICTURE_PATH = new RegExp(`^/i/(\\d{1,10})/${KIND_GROUP}-([0-9a-f]{12})\\.webp$`);
const UPLOAD_PATH = new RegExp(`^/api/v1/images/${KIND_GROUP}$`);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const nowS = Math.floor(Date.now() / 1000);
    const elsewhere = moved(request, env, url);
    if (elsewhere) {
      return elsewhere;
    }
    const file = url.pathname.match(/^\/api\/v1\/replays\/([0-9a-f]{64})$/);
    const picture = url.pathname.match(PICTURE_PATH);
    const replays = env.REPLAYS_ORIGIN ? new URL(env.REPLAYS_ORIGIN) : null;
    const showPicture = () =>
      picture && (request.method === "GET" || request.method === "HEAD")
        ? servePicture(env, Number(picture[1]), picture[2], picture[3], url.searchParams.has("download"), request.method === "HEAD")
        : json({ error: "not_found" }, 404);
    if (replays && url.host === replays.host) {
      if (picture) {
        return showPicture();
      }
      return file && request.method === "GET" ? serve(env, file[1]) : json({ error: "not_found" }, 404);
    }
    if (replays && (file || picture)) {
      return Response.redirect(`${replays.origin}${url.pathname}${url.search}`, 301);
    }
    if (picture) {
      return showPicture();
    }
    const upload = url.pathname.match(UPLOAD_PATH);
    if (upload) {
      return request.method === "PUT"
        ? putPicture(request, env, nowS, upload[1] as Kind, ctx)
        : json({ error: "method_not_allowed" }, 405, { allow: "PUT" });
    }
    const gallery = url.pathname.match(/^\/api\/v1\/images\/(\d{1,10})$/);
    if (gallery) {
      return request.method === "GET" ? listPictures(env, request, Number(gallery[1])) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (url.pathname === "/api/v1/images") {
      return request.method === "DELETE" ? removeFromApp(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "DELETE" });
    }
    if (url.pathname === "/api/user/images") {
      return request.method === "DELETE" ? removeFromSite(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "DELETE" });
    }
    if (url.pathname.startsWith("/api/v1/images/")) {
      return json({ error: "not_found" }, 404);
    }
    if (url.pathname === "/api/v1/scan-reports") {
      return scanReport(request, env, nowS);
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
    if (url.pathname === "/api/v1/terms") {
      return request.method === "POST" ? agree(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "POST" });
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
    if (url.pathname === "/api/user/browser-scans") {
      if (request.method === "POST") {
        return startScan(request, env, nowS, ctx);
      }
      return request.method === "GET" ? scanState(request, env, nowS) : json({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
    }
    const browserScan = url.pathname.match(/^\/api\/user\/browser-scans\/([A-Za-z0-9_-]{22})$/);
    if (browserScan) {
      return request.method === "GET" ? oneScan(request, env, nowS, browserScan[1]) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    const siteReplay = url.pathname.match(/^\/api\/user\/submissions\/([A-Za-z0-9_-]{22})\/replays\/(\d{1,5})$/);
    if (siteReplay) {
      return request.method === "PUT"
        ? attachOnSite(request, env, nowS, siteReplay[1], Number(siteReplay[2]), ctx)
        : json({ error: "method_not_allowed" }, 405, { allow: "PUT" });
    }
    const single = url.pathname.match(/^\/api\/submission\/([A-Za-z0-9_-]{22})$/);
    if (single) {
      return request.method === "GET" ? one(request, env, nowS, single[1], pageOf(url)) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    const progress = url.pathname.match(/^\/api\/v1\/progress\/(\d{1,10})$/);
    if (progress) {
      return request.method === "GET"
        ? progressPage(env, Number(progress[1]), Number(url.searchParams.get("offset") ?? "0"), Number(url.searchParams.get("limit") ?? "20"), url.origin)
        : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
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
      return USERNAME.test(identifier) ? player(env, identifier, pageOf(url), url.origin) : json({ error: "not_found" }, 404);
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
    if (url.pathname.startsWith("/api/v1/restore/")) {
      if (request.method !== "POST") {
        return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
      }
      const osuId = await accountOf(bearerOf(request), env.DB, nowS);
      if (osuId === null) {
        return loginRequired();
      }
      if (url.pathname === `/api/v1/restore/${osuId}/estimate` && !url.search) {
        return json(await gate.restoreEstimate(osuId), 200, { "cache-control": "private, no-store" });
      }
      if (url.pathname === `/api/v1/restore/${osuId}/finish` && !url.search) {
        await gate.restoreEvent(osuId, "finished");
        return json({ released: true }, 200, { "cache-control": "private, no-store" });
      }
      const match = url.pathname.match(/^\/api\/v1\/restore\/([1-9]\d{0,9})\/(maps|scores)\/(0|[1-9]\d{0,9})$/);
      if (!match || url.search) {
        return json({ error: "bad_request" }, 400);
      }
      if (Number(match[1]) !== osuId) {
        return json({ error: "not_your_scan" }, 403);
      }
      const kind = match[2] === "maps" ? "maps" : "scores";
      const value = Number(match[3]);
      if (value > 0xffffffff || (kind === "maps" ? value % 100 !== 0 : value === 0)) {
        return json({ error: "bad_request" }, 400);
      }
      const result = await gate.restore(osuId, kind, value);
      const response = kind === "scores" && result.kind === "ok" && result.status === 404
        ? json({ scores: [] })
        : answer(result);
      response.headers.set("cache-control", "private, no-store");
      return response;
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
      controller.cron === DAILY
        ? runAll([() => sweep(env, nowS), () => reportStalled(env, nowS), () => checkFormula(env, nowS)])
        : runAll(
            [() => runChecks(env, nowS), () => fillPlays(env, nowS), () => fillTops(env, nowS), () => expire(env, nowS)],
            [() => trackProgress(env, nowS).then(() => checkProgress(env, nowS))],
            [() => crawlCatalog(env)],
          ),
    );
  },
} satisfies ExportedHandler<Env>;
