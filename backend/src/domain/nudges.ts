// Automatic nudges for leagues without a timer (manual progression): a
// friendly League Bot reminder, then escalating Shame Post warnings, spaced
// by the league's pace, at most MAX_AUTO_NUDGES per phase, never during quiet
// hours in the league's timezone. Shared with the frontend (settings UI and
// mock). The scheduling lives in handlers/nudges.ts.

export const NUDGE_PACES = ["off", "relaxed", "normal", "brisk"] as const;
export type NudgePace = (typeof NUDGE_PACES)[number];

/** Hours between automatic posts, by pace. */
export const NUDGE_GAP_HOURS: Record<Exclude<NudgePace, "off">, number> = { relaxed: 72, normal: 48, brisk: 36 };

/** After this many automatic posts in a phase, it goes quiet. */
export const MAX_AUTO_NUDGES = 4;

/** Automatic posts only go out from 9:00 to 20:59, league time. */
export const NUDGE_HOURS = { from: 9, until: 21 } as const;

export interface NudgeSettings {
  pace: NudgePace;
  /** IANA timezone for quiet hours, e.g. "America/New_York". */
  timeZone: string;
}

export const DEFAULT_NUDGE_SETTINGS: NudgeSettings = { pace: "normal", timeZone: "America/New_York" };

export const isNudgePace = (value: unknown): value is NudgePace =>
  typeof value === "string" && (NUDGE_PACES as readonly string[]).includes(value);

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function nudgeSettings(stored: Partial<NudgeSettings> | undefined): NudgeSettings {
  return {
    pace: isNudgePace(stored?.pace) ? stored.pace : DEFAULT_NUDGE_SETTINGS.pace,
    timeZone: isTimeZone(stored?.timeZone) ? stored.timeZone : DEFAULT_NUDGE_SETTINGS.timeZone,
  };
}

/** Whether `at` falls inside the posting window in `timeZone`. */
export function inNudgeHours(at: Date, timeZone: string): boolean {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(at));
  return hour >= NUDGE_HOURS.from && hour < NUDGE_HOURS.until;
}
