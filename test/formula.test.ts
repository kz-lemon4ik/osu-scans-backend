import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { CSPROJ_URL, FORMULA, checkFormula } from "../src/formula";
import worker from "../src/index";
import { DAILY } from "../src/sweep";
import { csproj, fakeOsu, relay } from "./helpers";

const nowS = () => Math.floor(Date.now() / 1000);
const DAY_S = 86400;

describe("the formula hook", () => {
  let restore = () => {};
  afterEach(() => restore());

  function github(answer: () => Response) {
    const source = fakeOsu((url) => (url.href === CSPROJ_URL ? answer() : undefined));
    restore = source.restore;
    return source;
  }

  it("reports a new formula version once", async () => {
    github(() => new Response(csproj("2026.1201.0")));
    const run = relay();
    await checkFormula(run.env, nowS());
    await checkFormula(run.env, nowS() + DAY_S);
    expect(run.texts).toHaveLength(1);
    expect(run.texts[0]).toContain("2026.1201.0");
    expect(run.texts[0]).toContain(FORMULA);
  });

  it("stays quiet while osu! uses the same formula", async () => {
    github(() => new Response(csproj(FORMULA)));
    const run = relay();
    await checkFormula(run.env, nowS());
    expect(run.texts).toEqual([]);
  });

  it("an unreadable answer stays quiet and is tried again the next day", async () => {
    let answer = () => new Response("oops", { status: 500 });
    github(() => answer());
    const run = relay();
    const start = nowS();
    await checkFormula(run.env, start);
    answer = () => new Response('<PackageReference Include="ppy.osu.Game.Rulesets.Osu" Version="$(OsuVersion)" />');
    await checkFormula(run.env, start + DAY_S);
    expect(run.texts).toEqual([]);
    answer = () => new Response(csproj("2026.1201.0"));
    await checkFormula(run.env, start + 2 * DAY_S);
    expect(run.texts).toHaveLength(1);
  });

  it("an alert the relay could not deliver is sent again the next day", async () => {
    github(() => new Response(csproj("2026.1201.0")));
    const start = nowS();
    const down = relay(false);
    await checkFormula(down.env, start);
    expect(down.texts).toHaveLength(1);
    const up = relay();
    await checkFormula(up.env, start + DAY_S);
    expect(up.texts).toHaveLength(1);
  });

  it("the daily cron checks the formula", async () => {
    github(() => new Response(csproj("2026.1201.0")));
    const run = relay();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: DAILY }), run.env, ctx);
    await waitOnExecutionContext(ctx);
    expect(run.texts).toHaveLength(1);
    expect(run.texts[0]).toContain("2026.1201.0");
  });
});
