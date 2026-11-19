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
