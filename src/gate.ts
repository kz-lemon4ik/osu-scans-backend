import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export interface QueueStats {
  maps: number;
  scans: number;
}

export class OsuGate extends DurableObject<Env> {
  async stats(): Promise<QueueStats> {
    return { maps: 0, scans: 0 };
  }
}
