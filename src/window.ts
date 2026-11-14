export const WINDOW_MS = 60_000;

export function slotDelay(calls: number[], now: number, limit: number): number {
  const recent = calls.filter((at) => at > now - WINDOW_MS).sort((a, b) => a - b);
  if (recent.length < limit) {
    return 0;
  }
  return recent[recent.length - limit] + WINDOW_MS - now;
}

export function record(calls: number[], now: number, limit: number): number[] {
  return [...calls.filter((at) => at > now - WINDOW_MS), now].sort((a, b) => a - b).slice(-limit);
}
