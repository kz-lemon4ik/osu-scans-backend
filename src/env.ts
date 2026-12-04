import type { OsuGate } from "./gate";

export interface Env {
  DB: D1Database;
  GATE: DurableObjectNamespace<OsuGate>;
  SUBMISSIONS: R2Bucket;
  RELEASES: R2Bucket;
  LIBRARY: R2Bucket;
  CHECKER: Fetcher;
  TGBOT: Fetcher;
  SCANNER: Fetcher;
  NOTIFY_SECRET: string;
  REPLAY_BUDGET_USD: string;
  BROWSER_BUDGET_USD: string;
  BROWSER_DAILY: string;
  BROWSER_DAILY_ACCOUNT: string;
  OSU_RATE_PER_MINUTE: string;
  DAILY_CEILING: string;
  ACCOUNT_CEILING: string;
  INLINE_CALLS: string;
  OSU_CLIENT_ID: string;
  OSU_CLIENT_SECRET: string;
  SITE_URL: string;
  ADMIN_IDS?: string;
  OSU_REDIRECT_URI: string;
  REPLAYS_ORIGIN?: string;
  MOVED_FROM?: string;
  REPLAYS_MOVED_FROM?: string;
  OSUDAILY_KEY?: string;
}
