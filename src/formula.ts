import type { Env } from "./env";
import { notify } from "./notify";

export const FORMULA = "2026.1026.0";
export const CSPROJ_URL =
  "https://raw.githubusercontent.com/ppy/osu-queue-score-statistics/master/osu.Server.Queues.ScoreStatisticsProcessor/osu.Server.Queues.ScoreStatisticsProcessor.csproj";
const TIMEOUT_MS = 10_000;
const OSU_RULESET = /<PackageReference\s+Include="ppy\.osu\.Game\.Rulesets\.Osu"\s+Version="(\d+(?:\.\d+)+)"/;

async function deployedFormula(): Promise<string | null> {
  try {
    const response = await fetch(CSPROJ_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) {
      return null;
    }
    return OSU_RULESET.exec(await response.text())?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function checkFormula(env: Env, nowS: number): Promise<void> {
  const version = await deployedFormula();
  if (version === null || version === FORMULA) {
    return;
  }
  const key = `formula:${version}`;
  if (await env.DB.prepare("SELECT 1 FROM notices WHERE key = ?").bind(key).first()) {
    return;
  }
  const sent = await notify(
    env,
    `Lost Scores: osu! перешла на формулу pp ${version}, программа считает по ${FORMULA}. Обнови форк rosu-pp, сверь его на стенде и выпусти программу с новой формулой.`,
  );
  if (sent) {
    await env.DB.prepare("INSERT INTO notices (key, at) VALUES (?, ?) ON CONFLICT DO NOTHING").bind(key, nowS).run();
  }
}
