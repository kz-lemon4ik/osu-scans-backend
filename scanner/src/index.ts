import { Container, ContainerProxy, getContainer, type OutboundHandlerContext } from "@cloudflare/containers";
import { type ScanStore, bundleKey, claim, expire, finish, giveBack, outcomeOf, report } from "../../src/scanning";

export { ContainerProxy };

interface Env extends ScanStore {
  BOX: DurableObjectNamespace<ScanBox>;
  LIBRARY: R2Bucket;
  API: Fetcher;
  API_ORIGIN: string;
  DUMPS_ORIGIN: string;
  SLOTS: string;
  LOCAL_BOX?: string;
}

interface Building {
  dump: string;
  since: number;
  failed?: boolean;
}

const MAPS = "library/osu/";
const META = "library/meta.json";
const BUILDING = "library/building.json";
const BUILDER = "library";
const MD5 = /^[0-9a-f]{32}$/;
const JOB_PATH = /^\/([A-Za-z0-9_-]{22})\/(heads|progress|finish)$/;
const DUMP = /\b(\d{4}_\d{2}_\d{2})_osu_files\.tar\.bz2\b/g;
const START_GRACE_S = 90;
const BUILD_LIMIT_S = 6 * 3600;
const MAX_MAP = 8 * 1024 * 1024;

const nowS = () => Math.floor(Date.now() / 1000);

export class ScanBox extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "3m";
  enableInternet = true;
}

async function md5Of(gzipped: Uint8Array): Promise<string | null> {
  try {
    const plain = await new Response(new Blob([gzipped]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    if (plain.byteLength > MAX_MAP) {
      return null;
    }
    const digest = await crypto.subtle.digest("MD5", plain);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

function boxOf(env: Env, ctx: OutboundHandlerContext | undefined, name: string): boolean {
  return env.LOCAL_BOX !== undefined || ctx?.containerId === env.BOX.idFromName(name).toString();
}

async function jobs(request: Request, env: Env, ctx?: OutboundHandlerContext): Promise<Response> {
  const match = new URL(request.url).pathname.match(JOB_PATH);
  if (!match) {
    return new Response("not found", { status: 404 });
  }
  const [, id, action] = match;
  const job = await env.DB.prepare("SELECT slot FROM browser_scans WHERE id = ? AND state = 'running'").bind(id).first<{ slot: string }>();
  if (!job || !boxOf(env, ctx, job.slot)) {
    return new Response("ignored", { status: request.method === "GET" ? 404 : 200 });
  }
  if (action === "heads" && request.method === "GET") {
    const object = await env.SUBMISSIONS.get(bundleKey(id));
    return object ? new Response(object.body, { headers: { "content-length": String(object.size) } }) : new Response("missing", { status: 404 });
  }
  if (request.method !== "POST") {
    return new Response("refused", { status: 405 });
  }
  let sent: Record<string, unknown>;
  try {
    sent = await request.json();
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (action === "progress") {
    const count = (value: unknown) => (typeof value === "number" ? value : null);
    const kept = await report(env, id, String(sent.stage ?? ""), count(sent.done), count(sent.total));
    return new Response(kept ? "kept" : "ignored");
  }
  const outcome = outcomeOf(sent);
  if (!outcome) {
    return new Response("bad request", { status: 400 });
  }
  const ended = await finish(env, id, outcome, nowS());
  await dispatch(env, nowS());
  return new Response(ended ? "finished" : "ignored");
}

async function library(request: Request, env: Env, ctx?: OutboundHandlerContext): Promise<Response> {
  const url = new URL(request.url);
  const name = url.pathname.slice(1);
  if (request.method !== "GET" && !boxOf(env, ctx, BUILDER)) {
    return new Response("refused", { status: 403 });
  }
  if (request.method === "GET" && name === "") {
    const listed = await env.LIBRARY.list({ prefix: MAPS, startAfter: url.searchParams.get("after") ? MAPS + url.searchParams.get("after") : undefined, limit: 1000 });
    const md5s = listed.objects.map((object) => object.key.slice(MAPS.length).replace(/\.gz$/, ""));
    return Response.json({ md5s, more: listed.truncated });
  }
  if (name === "meta.json" && request.method === "PUT") {
    await env.LIBRARY.put(META, await request.text(), { httpMetadata: { contentType: "application/json" } });
    await env.LIBRARY.delete(BUILDING);
    return new Response("stored");
  }
  if (!MD5.test(name)) {
    return new Response("not found", { status: 404 });
  }
  if (request.method === "GET") {
    const object = await env.LIBRARY.get(`${MAPS}${name}.gz`);
    return object ? new Response(object.body, { headers: { "content-length": String(object.size) } }) : new Response("missing", { status: 404 });
  }
  if (request.method === "PUT") {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > MAX_MAP || (await md5Of(bytes)) !== name) {
      return new Response("refused", { status: 400 });
    }
    await env.LIBRARY.put(`${MAPS}${name}.gz`, bytes, { httpMetadata: { contentType: "application/gzip" } });
    return new Response("stored");
  }
  return new Response("refused", { status: 405 });
}

const HOSTS: Record<string, (request: Request, env: Env, ctx?: OutboundHandlerContext) => Promise<Response> | Response> = {
  "jobs.scans": (request: Request, env: Env, ctx?: OutboundHandlerContext) => jobs(request, env, ctx),
  "library.scans": (request: Request, env: Env, ctx?: OutboundHandlerContext) => library(request, env, ctx),
  "api.scans": (request: Request, env: Env) => {
    const url = new URL(request.url);
    const forwarded = new Request(new URL(`${url.pathname}${url.search}`, env.API_ORIGIN), request);
    return env.LOCAL_BOX ? fetch(forwarded) : env.API.fetch(forwarded);
  },
  "ppy.dumps": (request: Request, env: Env) => {
    const path = new URL(request.url).pathname;
    if (request.method !== "GET" || !/^\/\d{4}_\d{2}_\d{2}_osu_files\.tar\.bz2$/.test(path)) {
      return new Response("refused", { status: 403 });
    }
    return fetch(`${env.DUMPS_ORIGIN}${path}`, { headers: { "user-agent": "osu-scans-library" } });
  },
};

ScanBox.outboundByHost = HOSTS;

function box(env: Env, name: string, request: Request): Promise<Response> {
  if (env.LOCAL_BOX) {
    const url = new URL(request.url);
    return fetch(new Request(`${env.LOCAL_BOX}${url.pathname}`, request));
  }
  return getContainer(env.BOX, name).fetch(request);
}

function slotsOf(env: Env): string[] {
  return env.SLOTS.split(",")
    .map((slot) => slot.trim())
    .filter((slot) => slot !== "" && slot !== BUILDER);
}

async function boxState(env: Env, name: string): Promise<Record<string, unknown> | null> {
  try {
    const answer = await box(env, name, new Request("http://box/"));
    return answer.ok ? await answer.json() : null;
  } catch {
    return null;
  }
}

async function dispatch(env: Env, now: number): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id, slot, started_at FROM browser_scans WHERE state = 'running'").all<{ id: string; slot: string; started_at: number }>();
  const busy = new Set<string>();
  for (const job of results) {
    if (now - job.started_at >= START_GRACE_S) {
      const state = await boxState(env, job.slot);
      if (state && state.job !== job.id && state.last !== job.id) {
        await giveBack(env, job.id);
        continue;
      }
    }
    busy.add(job.slot);
  }
  for (const slot of slotsOf(env)) {
    if (busy.has(slot)) {
      continue;
    }
    const job = await claim(env, slot, now);
    if (!job) {
      return;
    }
    const started = await box(env, slot, new Request("http://box/run", { method: "POST", body: JSON.stringify(job), headers: { "content-type": "application/json" } })).catch(
      () => null,
    );
    if (started?.status !== 202) {
      await giveBack(env, job.id);
    }
  }
}

async function newestDump(env: Env): Promise<string | null> {
  const page = await fetch(`${env.DUMPS_ORIGIN}/`, { headers: { "user-agent": "osu-scans-library" } });
  if (!page.ok) {
    return null;
  }
  const dumps = [...(await page.text()).matchAll(DUMP)].map((match) => match[1]).sort();
  return dumps.at(-1) ?? null;
}

async function tendLibrary(env: Env, now: number, look: boolean): Promise<void> {
  const building = await env.LIBRARY.get(BUILDING).then((object) => (object ? object.json<Building>() : null));
  const meta = await env.LIBRARY.get(META).then((object) => (object ? object.json<{ dump: string }>() : null));
  if (building && !building.failed && now - building.since < BUILD_LIMIT_S) {
    const state = await boxState(env, BUILDER);
    if (state?.state === "running" || (state?.state !== "failed" && now - building.since < 600)) {
      return;
    }
    await env.LIBRARY.put(BUILDING, JSON.stringify({ ...building, failed: true } satisfies Building));
    return;
  }
  if (!look && (meta || building)) {
    return;
  }
  const dump = await newestDump(env);
  if (!dump || meta?.dump === dump) {
    if (building) {
      await env.LIBRARY.delete(BUILDING);
    }
    return;
  }
  const started = await box(env, BUILDER, new Request("http://box/library", { method: "POST", body: JSON.stringify({ dump }), headers: { "content-type": "application/json" } })).catch(
    () => null,
  );
  if (started?.status === 202) {
    await env.LIBRARY.put(BUILDING, JSON.stringify({ dump, since: now } satisfies Building));
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const local = env.LOCAL_BOX ? url.pathname.match(/^\/__box\/([a-z.]+)(\/.*)$/) : null;
    if (local && HOSTS[local[1]]) {
      return HOSTS[local[1]](new Request(`http://${local[1]}${local[2]}${url.search}`, request), env);
    }
    if (url.host !== "scanner" || request.method !== "POST" || url.pathname !== "/kick") {
      return new Response("not found", { status: 404 });
    }
    ctx.waitUntil(dispatch(env, nowS()));
    return new Response("kicked", { status: 202 });
  },

  async scheduled(controller, env, ctx): Promise<void> {
    const now = nowS();
    const look = new Date(controller.scheduledTime).getUTCMinutes() === 7;
    ctx.waitUntil(
      Promise.allSettled([expire(env, now).then(() => dispatch(env, now)), tendLibrary(env, now, look)]).then((results) => {
        const failed = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
        if (failed.length > 0) {
          throw new AggregateError(failed, "scanner jobs failed");
        }
      }),
    );
  },
} satisfies ExportedHandler<Env>;
