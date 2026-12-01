import { SELF, env } from "cloudflare:test";
import { expect, vi } from "vitest";
import { createSession, saveAccount } from "../src/auth";
import type { Env } from "../src/env";

export interface OsuCall {
  url: URL;
  method: string;
  authorization: string | null;
  version: string | null;
  signal: AbortSignal | null;
  body: string;
}

export type OsuRoute = (url: URL) => Response | Promise<Response> | undefined;

export function fakeOsu(route: OsuRoute) {
  const calls: OsuCall[] = [];
  let tokens = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.text() : "";
    calls.push({
      url,
      method: request.method,
      authorization: request.headers.get("authorization"),
      version: request.headers.get("x-api-version"),
      signal: init?.signal ?? null,
      body,
    });
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code") {
        const code = form.get("code") ?? "";
        return code === "bad"
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : Response.json({ access_token: `user-${code}`, expires_in: 86400, token_type: "Bearer" });
      }
      tokens += 1;
      return Response.json({ access_token: `t${tokens}`, expires_in: 86400, token_type: "Bearer" });
    }
    return route(url) ?? new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  });
  return {
    calls,
    apiCalls: () => calls.filter((call) => call.url.pathname.startsWith("/api/v2/")),
    tokenCalls: () => calls.filter((call) => call.url.pathname === "/oauth/token"),
    restore: () => spy.mockRestore(),
  };
}

export const user = { id: 7, username: "Synthetic", statistics: { pp: 1234.5 } };

export async function bearer(osuId: number): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await createSession(env.DB, osuId, "app", Math.floor(Date.now() / 1000))}` };
}

export async function storeScan(osuId: number, visibility: "public" | "private" = "public"): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO submissions (id, osu_id, created_at, made_at, visibility, status, lost_total, lost_ranked, app, formula, data_hash, size) VALUES (?, ?, 1796000000, 1796000000, ?, 'unverified', 0, 0, '7.27.0', '2026.1026.0', ?, 0)",
  )
    .bind(`scan-of-${osuId}`, osuId, visibility, `hash-of-${osuId}`)
    .run();
}

export function lostRow(id: number) {
  return {
    pp: 200 + id,
    kept_pp: 150,
    score: 900_000,
    kept_score: 950_000,
    mods: "HDDT",
    unix_time: 1_700_000_000 + id,
    played: "2023-11-14",
    status: "ranked",
    beatmap_md5: id.toString(16).padStart(32, "0"),
    beatmap_id: id,
    beatmapset_id: id * 10,
    artist: "Artist",
    title: `Title ${id}`,
    version: "Insane",
    file: "map.osu",
    creator: "Mapper",
    hits: { n300: 500, n100: 10, n50: 1, misses: 2 },
    accuracy: 98.5,
    grade: "A",
    max_combo: 700,
  };
}

export function scanOf(osuId: number, overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    made_at: 1_790_000_000,
    player_id: osuId,
    player_name: "Synthetic",
    include_all: false,
    check_missing: false,
    lost: [lostRow(1), lostRow(2)],
    lost_total: 2,
    lost_ranked: 2,
    potential: {
      current_pp: 1000,
      potential_pp: 1054.5,
      current_accuracy: 98.1,
      potential_accuracy: 98,
      global_rank: 12345,
      lost_in_top: 2,
      rows: [],
      online: [],
    },
    ...overrides,
  };
}

export function relay(ok = true) {
  const texts: string[] = [];
  const fetcher = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.headers.get("x-notify-secret")).toBe(env.NOTIFY_SECRET);
      texts.push((await request.json<{ text: string }>()).text);
      return ok ? Response.json({ ok: true }) : Response.json({ ok: false }, { status: 502 });
    },
  } as unknown as Fetcher;
  return { texts, env: { ...env, TGBOT: fetcher } as Env };
}

export function csproj(version: string): string {
  return [
    '<Project Sdk="Microsoft.NET.Sdk">',
    "    <ItemGroup>",
    `        <PackageReference Include="ppy.osu.Game" Version="${version}" />`,
    `        <PackageReference Include="ppy.osu.Game.Rulesets.Mania" Version="${version}" />`,
    `        <PackageReference Include="ppy.osu.Game.Rulesets.Osu" Version="${version}" />`,
    "    </ItemGroup>",
    "</Project>",
  ].join("\n");
}

export async function publish(osuId: number, scan: Record<string, unknown>, status = "verified"): Promise<string> {
  await saveAccount(env.DB, { id: osuId, username: `Player${osuId}`, previous_usernames: [] }, Math.floor(Date.now() / 1000));
  await env.DB.prepare("UPDATE submissions SET created_at = created_at - 3601 WHERE osu_id = ?").bind(osuId).run();
  await env.DB.prepare("UPDATE submission_log SET at = at - 3601 WHERE osu_id = ?").bind(osuId).run();
  const headers = await bearer(osuId);
  const sent = await SELF.fetch("https://api.test/api/v1/submissions", {
    method: "POST",
    headers,
    body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan }),
  });
  expect(sent.status).toBe(201);
  const { id } = await sent.json<{ id: string }>();
  await SELF.fetch(`https://api.test/api/v1/submissions/${id}/publish`, { method: "POST", headers });
  await env.DB.prepare("UPDATE submissions SET status = ? WHERE id = ?").bind(status, id).run();
  return id;
}

export function webpPicture(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(64);
  const view = new DataView(bytes.buffer);
  const packed = (width - 1) | ((height - 1) << 14);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, 56, true);
  bytes.set(new TextEncoder().encode("WEBPVP8L"), 8);
  view.setUint32(16, 44, true);
  bytes.set([0x2f, packed & 0xff, (packed >>> 8) & 0xff, (packed >>> 16) & 0xff, (packed >>> 24) & 0xff], 20);
  return bytes;
}

export function timelineOf(overrides: Record<string, unknown> = {}) {
  const first = (milestone: number, time: number) => ({
    milestone,
    time,
    then: milestone + 12.5,
    now: milestone - 20,
    deleted: false,
    overweighted: false,
    title: `Song ${milestone}`,
    version: "Insane",
    beatmap_id: milestone,
    beatmapset_id: milestone * 10,
  });
  return {
    made_at: 1_790_000_000,
    first_play: 1_400_000_000,
    systems: [
      { start: 1_398_902_400, name: "ppv2", approximate: true },
      { start: 1_549_324_800, name: "Angles and streams", approximate: false },
    ],
    points: [
      { time: 1_400_000_000, kept: 120.5, all: 130, today: 118 },
      { time: 1_549_324_800, kept: 900, all: 950.25, today: 905.5 },
    ],
    reworks: [{ system: 1, time: 1_549_324_800, before: 880, after: 900, moved: [{ title: "Song 300", version: "Insane", creator: "Mapper", before: 290, after: 318.5 }] }],
    firsts_then: [first(100, 1_400_000_000), { ...first(200, 1_500_000_000), earlier: { time: 1_499_000_000, pp: 205, title: "Qualified", version: "Extra" }, from_profile: true }],
    firsts_now: [{ ...first(100, 1_400_000_000), mods: "HDDT" }],
    regains: [first(200, 1_560_000_000)],
    stars: {
      then: { pass: [{ ...first(3, 1_450_000_000), then: 3.21, now: 2.95 }], full_combo: [], perfect: [] },
      now: { pass: [{ ...first(2, 1_450_000_000), then: 3.21, now: 2.95 }], full_combo: [], perfect: [] },
    },
    totals_then: [{ milestone: 1000, time: 1_600_000_000 }],
    totals_now: [],
    formulas: [1200, 1350.5],
    playcounts: [
      { time: 1_398_902_400, count: 12 },
      { time: 1_401_580_800, count: 340 },
    ],
    ...overrides,
  };
}
