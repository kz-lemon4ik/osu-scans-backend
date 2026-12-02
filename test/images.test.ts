import { SELF, createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createSession, saveAccount } from "../src/auth";
import type { Env } from "../src/env";
import { putPicture, removeFromApp, webpSize } from "../src/images";
import { sweep } from "../src/sweep";
import { bearer, storeScan } from "./helpers";

const SITE = "https://site.test";

function riff(chunk: string, payload: number[], total = 64): Uint8Array {
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, total - 8, true);
  bytes.set(new TextEncoder().encode(`WEBP${chunk}`), 8);
  view.setUint32(16, total - 20, true);
  bytes.set(payload, 20);
  for (let index = 20 + payload.length; index < total; index += 1) {
    bytes[index] = index & 0xff;
  }
  return bytes;
}

function lossless(width: number, height: number, total = 64): Uint8Array {
  const packed = (width - 1) | ((height - 1) << 14);
  return riff("VP8L", [0x2f, packed & 0xff, (packed >>> 8) & 0xff, (packed >>> 16) & 0xff, (packed >>> 24) & 0xff], total);
}

function lossy(width: number, height: number): Uint8Array {
  return riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, width & 0xff, width >> 8, height & 0xff, height >> 8]);
}

function chunk(name: string, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(8 + payload.length + (payload.length % 2));
  bytes.set(new TextEncoder().encode(name), 0);
  new DataView(bytes.buffer).setUint32(4, payload.length, true);
  bytes.set(payload, 8);
  return bytes;
}

function container(chunks: Uint8Array[]): Uint8Array {
  const total = 12 + chunks.reduce((sum, part) => sum + part.length, 0);
  const bytes = new Uint8Array(total);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  new DataView(bytes.buffer).setUint32(4, total - 8, true);
  bytes.set(new TextEncoder().encode("WEBP"), 8);
  let at = 12;
  for (const part of chunks) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

function header(width: number, height: number, flags: number): Uint8Array {
  const w = width - 1;
  const h = height - 1;
  return chunk("VP8X", new Uint8Array([flags, 0, 0, 0, w & 0xff, (w >> 8) & 0xff, w >> 16, h & 0xff, (h >> 8) & 0xff, h >> 16]));
}

function extended(width: number, height: number, flags: number, ...more: Uint8Array[]): Uint8Array {
  return container([header(width, height, flags), lossless(width, height).subarray(12), ...more]);
}

async function player(osuId = 7): Promise<Record<string, string>> {
  await saveAccount(env.DB, { id: osuId, username: `Synthetic${osuId}`, previous_usernames: [] }, Math.floor(Date.now() / 1000));
  await storeScan(osuId);
  return bearer(osuId);
}

function put(kind: string, body: Uint8Array, headers: Record<string, string>): Promise<Response> {
  return SELF.fetch(`https://api.test/api/v1/images/${kind}`, { method: "PUT", headers, body });
}

interface Listed {
  username: string | null;
  images: { kind: string; url: string; width: number; height: number; created_at: number }[];
}

async function listed(osuId = 7): Promise<Listed> {
  const response = await SELF.fetch(`https://api.test/api/v1/images/${osuId}`);
  expect(response.status).toBe(200);
  return response.json<Listed>();
}

async function storedKeys(): Promise<string[]> {
  return (await env.SUBMISSIONS.list({ prefix: "images/" })).objects.map((object) => object.key);
}

async function storedBytes(): Promise<number> {
  return (await env.DB.prepare("SELECT bytes FROM storage_total WHERE id = 1").first<{ bytes: number }>())?.bytes ?? -1;
}

describe("share pictures", () => {
  it("reads the size of lossless, lossy and extended WebP pictures and refuses the rest", () => {
    expect(webpSize(lossless(1600, 4200))).toEqual({ width: 1600, height: 4200 });
    expect(webpSize(lossy(800, 600))).toEqual({ width: 800, height: 600 });
    expect(webpSize(extended(1200, 900, 0x10))).toEqual({ width: 1200, height: 900 });
    expect(webpSize(extended(1200, 900, 0x02))).toBeNull();
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    expect(webpSize(png)).toBeNull();
    const cut = lossless(10, 10).slice(0, 40);
    expect(webpSize(cut)).toBeNull();
    expect(webpSize(lossy(0, 10))).toBeNull();
  });

  it("takes pictures as wide as the program draws them and refuses wider ones that would take a viewer's memory", () => {
    expect(webpSize(lossless(1960, 13100))).toEqual({ width: 1960, height: 13100 });
    expect(webpSize(lossless(1040, 280))).toEqual({ width: 1040, height: 280 });
    expect(webpSize(lossless(2048, 16383))).toEqual({ width: 2048, height: 16383 });
    expect(webpSize(lossless(16383, 16383))).toBeNull();
    expect(webpSize(lossless(2049, 600))).toBeNull();
    expect(webpSize(extended(4000, 4000, 0x10))).toBeNull();
  });

  it("refuses a WebP whose chunks do not make up the whole file", () => {
    const short = lossless(100, 100, 4096);
    new DataView(short.buffer).setUint32(16, 10, true);
    expect(webpSize(short)).toBeNull();
    expect(webpSize(extended(100, 100, 0x20, chunk("ICCP", new Uint8Array(7))))).toEqual({ width: 100, height: 100 });
    expect(webpSize(extended(100, 100, 0, chunk("JUNK", new Uint8Array(4000))))).toBeNull();
    expect(webpSize(extended(100, 100, 0, chunk("ANIM", new Uint8Array(6))))).toBeNull();
    expect(webpSize(extended(100, 100, 0, lossless(100, 100).subarray(12)))).toBeNull();
    expect(webpSize(container([header(100, 100, 0)]))).toBeNull();
    expect(webpSize(container([lossless(100, 100).subarray(12), lossless(100, 100).subarray(12)]))).toBeNull();
  });

  it("takes no picture from an account without a scan", async () => {
    await saveAccount(env.DB, { id: 9, username: "Newcomer", previous_usernames: [] }, Math.floor(Date.now() / 1000));
    await storeScan(8);
    const headers = await bearer(9);
    const refused = await put("badge", lossless(100, 100), headers);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "no_scan" });
    expect(await storedKeys()).toEqual([]);
    expect(await storedBytes()).toBe(0);
    await storeScan(9, "private");
    expect((await put("badge", lossless(100, 100), headers)).status).toBe(200);
  });

  it("keeps the seven pictures of a player and lists them for the site", async () => {
    const headers = await player();
    for (const [kind, width] of [["milestones", 1960], ["stars", 1960], ["account", 1960], ["unranked", 1960], ["badge", 960], ["lost", 1600], ["potential", 1600]] as const) {
      const response = await put(kind, lossless(width, 2400), headers);
      expect(response.status, kind).toBe(200);
      const body = await response.json<{ url: string; page: string }>();
      expect(body.url).toMatch(new RegExp(`^https://replays\\.test/i/7/${kind}-[0-9a-f]{12}\\.webp$`));
      expect(body.page).toBe(`${SITE}/pictures/7`);
    }
    const shown = await listed();
    expect(shown.username).toBe("Synthetic7");
    expect(shown.images.map((image) => [image.kind, image.width, image.height])).toEqual([
      ["badge", 960, 2400],
      ["lost", 1600, 2400],
      ["potential", 1600, 2400],
      ["unranked", 1960, 2400],
      ["milestones", 1960, 2400],
      ["account", 1960, 2400],
      ["stars", 1960, 2400],
    ]);
    expect(await storedKeys()).toHaveLength(7);
    expect(await storedBytes()).toBe(64 * 7);
    const served = await SELF.fetch(shown.images[3].url);
    expect(served.status).toBe(200);
  });

  it("serves a picture from the content host for a day and as a download on request", async () => {
    const headers = await player();
    const picture = lossless(960, 540);
    const { url } = await (await put("badge", picture, headers)).json<{ url: string }>();
    const served = await SELF.fetch(url);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/webp");
    expect(served.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(served.headers.get("access-control-allow-origin")).toBeNull();
    expect(served.headers.get("content-disposition")).toBeNull();
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(picture);
    const download = await SELF.fetch(`${url}?download=1`);
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="osu-scans-badge.webp"');
    const path = new URL(url).pathname;
    const elsewhere = await SELF.fetch(`https://api.test${path}`, { redirect: "manual" });
    expect(elsewhere.status).toBe(301);
    expect(elsewhere.headers.get("location")).toBe(url);
    expect((await SELF.fetch(url.replace(/-[0-9a-f]{12}\.webp$/, "-000000000000.webp"))).status).toBe(404);
  });

  it("replaces a picture with the next one, frees its file and keeps an unchanged one as it is", async () => {
    const headers = await player();
    const first = await (await put("lost", lossless(1600, 3000), headers)).json<{ url: string }>();
    const again = await (await put("lost", lossless(1600, 3000), headers)).json<{ url: string }>();
    expect(again.url).toBe(first.url);
    const next = await (await put("lost", lossless(1600, 3200, 80), headers)).json<{ url: string }>();
    expect(next.url).not.toBe(first.url);
    expect((await SELF.fetch(first.url)).status).toBe(404);
    expect((await SELF.fetch(next.url)).status).toBe(200);
    expect(await storedKeys()).toHaveLength(1);
    expect(await storedBytes()).toBe(80);
    expect((await listed()).images.map((image) => image.height)).toEqual([3200]);
  });

  it("takes only real WebP pictures of known kinds from signed-in players", async () => {
    const headers = await player();
    expect((await put("badge", lossless(10, 10), {})).status).toBe(401);
    expect((await put("badge", lossless(10, 10), { authorization: "Bearer unknown" })).status).toBe(401);
    expect((await put("avatar", lossless(10, 10), headers)).status).toBe(404);
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    expect(await (await put("badge", png, headers)).json()).toEqual({ error: "not_webp" });
    expect((await put("badge", extended(10, 10, 0x02), headers)).status).toBe(400);
    const huge = lossless(10, 10, 4 * 1024 * 1024 + 8);
    expect((await put("badge", huge, headers)).status).toBe(413);
    expect((await SELF.fetch("https://api.test/api/v1/images/badge", { headers })).status).toBe(405);
    expect(await storedKeys()).toHaveLength(0);
  });

  it("pauses pictures while the storage budget is used up", async () => {
    const headers = await player();
    await env.DB.prepare("UPDATE storage_total SET bytes = ? WHERE id = 1").bind(400e9).run();
    const paused = await put("badge", lossless(10, 10), headers);
    expect(paused.status).toBe(503);
    expect(await paused.json()).toEqual({ error: "images_paused", retry_after: 3600 });
    expect(await storedKeys()).toHaveLength(0);
  });

  it("removes every picture of a player from the program or from the site", async () => {
    const headers = await player();
    for (const kind of ["badge", "lost", "potential"]) {
      await put(kind, lossless(100, 100), headers);
    }
    const fromApp = await SELF.fetch("https://api.test/api/v1/images", { method: "DELETE", headers });
    expect(await fromApp.json()).toEqual({ removed: 3 });
    expect((await listed()).images).toEqual([]);
    expect(await storedKeys()).toHaveLength(0);
    expect(await storedBytes()).toBe(0);
    await put("badge", lossless(100, 100), headers);
    const web = await createSession(env.DB, 7, "web", Math.floor(Date.now() / 1000));
    const cookie = `__Host-lost_scores_session=${web}`;
    const remove = (extra: Record<string, string>) => SELF.fetch("https://api.test/api/user/images", { method: "DELETE", headers: extra });
    expect((await remove({ cookie, origin: "https://elsewhere.test" })).status).toBe(403);
    expect((await remove({ origin: SITE })).status).toBe(401);
    expect(await (await remove({ cookie, origin: SITE })).json()).toEqual({ removed: 1 });
    expect(await storedKeys()).toHaveLength(0);
  });

  it("keeps no file when the picture row cannot be written", async () => {
    const headers = await player();
    const failing = new Proxy(env.DB, {
      get(target, name) {
        if (name === "batch") {
          return () => Promise.reject(new Error("D1 is down"));
        }
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const broken = { ...env, DB: failing } as Env;
    const request = new Request("https://api.test/api/v1/images/badge", { method: "PUT", headers, body: lossless(100, 100) });
    await expect(putPicture(request, broken, Math.floor(Date.now() / 1000), "badge", createExecutionContext())).rejects.toThrow("D1 is down");
    expect(await storedKeys()).toEqual([]);
    expect(await storedBytes()).toBe(0);
  });

  it("removes pictures again after the storage failed to delete them the first time", async () => {
    const headers = await player();
    for (const kind of ["badge", "lost", "potential"]) {
      await put(kind, lossless(100, 100), headers);
    }
    const bucket = {
      list: (...args: Parameters<R2Bucket["list"]>) => env.SUBMISSIONS.list(...args),
      delete: () => Promise.reject(new Error("R2 is down")),
    } as unknown as R2Bucket;
    const broken = { ...env, SUBMISSIONS: bucket } as Env;
    const request = () => new Request("https://api.test/api/v1/images", { method: "DELETE", headers });
    await expect(removeFromApp(request(), broken, Math.floor(Date.now() / 1000))).rejects.toThrow("R2 is down");
    expect((await listed()).images).toHaveLength(3);
    expect(await (await removeFromApp(request(), env, Math.floor(Date.now() / 1000))).json()).toEqual({ removed: 3 });
    expect(await storedKeys()).toEqual([]);
    expect(await storedBytes()).toBe(0);
  });

  it("sweeps picture files no row points to and keeps the rest", async () => {
    const headers = await player();
    await put("badge", lossless(100, 100), headers);
    await env.SUBMISSIONS.put("images/7/lost/stray.webp", lossless(100, 100));
    await sweep(env, Math.floor(Date.now() / 1000) + 2 * 3600);
    const kept = await storedKeys();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^images\/7\/badge\//);
  });

  it("keeps out a picture whose player was blocked while it was uploading", async () => {
    const headers = await player();
    const picture = lossless(100, 100);
    const body = new ReadableStream({
      async pull(controller) {
        await env.DB.prepare("INSERT INTO picture_blocks (osu_id, at, by_id) VALUES (7, 1, 1)").run();
        controller.enqueue(picture);
        controller.close();
      },
    }, { highWaterMark: 0 });
    const request = new Request("https://api.test/api/v1/images/badge", { method: "PUT", headers: { ...headers, "content-length": String(picture.length) }, body, duplex: "half" } as RequestInit);
    const answer = await putPicture(request, env as Env, Math.floor(Date.now() / 1000), "badge", createExecutionContext());
    expect(answer.status).toBe(403);
    expect(await answer.json()).toEqual({ error: "pictures_blocked" });
    expect((await listed()).images).toEqual([]);
    expect(await storedKeys()).toEqual([]);
    expect(await storedBytes()).toBe(0);
  });

  it("uploads an unchanged picture again when its file went missing", async () => {
    const headers = await player();
    const picture = lossless(120, 80);
    const { url } = await (await put("badge", picture, headers)).json<{ url: string }>();
    await env.SUBMISSIONS.delete(await storedKeys());
    expect((await SELF.fetch(url)).status).toBe(404);
    const again = await put("badge", picture, headers);
    expect(again.status).toBe(200);
    expect((await SELF.fetch(url)).status).toBe(200);
    expect(await storedKeys()).toHaveLength(1);
  });

  it("lists nothing for a player without pictures", async () => {
    expect(await listed(999)).toEqual({ username: null, images: [] });
    await player(8);
    expect(await listed(8)).toEqual({ username: null, images: [] });
    expect((await SELF.fetch("https://api.test/api/v1/images/abc")).status).toBe(404);
  });
});
