export type HostGender = "female" | "male";

/** Host voice cue sheet as served by POST /quick/rooms/{code}/host (see lambda/host/cue-sheet.ts). */
export interface Cue {
  url: string;
  ms: number;
}

export interface HostSheet {
  host: string;
  streamId: string;
  status: "preparing" | "ready";
  /** A recorded host: plays a `clue_copout` line instead of reading each clue, and never speaks answers. */
  recorded?: boolean;
  library: Record<string, Cue[]>;
  /** Extra lines per moment for players whose likely gender is set in `names`. */
  gendered?: Partial<Record<HostGender, Record<string, Cue[]>>>;
  intro?: Cue;
  names: Record<string, { pick?: Cue[]; winner?: Cue; gender?: HostGender }>;
  clues: Record<string, Cue>;
  /** Quick "Category, for N." lines played before each clue while the buzzer is closed. */
  callouts?: Record<string, Cue>;
  /** Playback speed for callouts; the server's buzz timing assumes it. */
  calloutRate?: number;
  puns: Record<string, Cue>;
  reveals: Record<string, Cue>;
}

/** The parts of the TV's game state the host reacts to. */
export interface HostSnapshot {
  phase: "choosing" | "buzzing" | "answering" | "ended";
  activeKey: string | null;
  chooserId: string | null;
  stealOpen: boolean;
  interludeUntil: number | null;
  used: number;
}

export interface HostResult {
  outcome: "correct" | "incorrect" | "unanswered";
  next: "steal" | "board" | "end";
  value: number;
}

export type HostEvent =
  | { type: "start" }
  | { type: "clue"; key: string }
  | { type: "buzz" }
  | { type: "result" }
  | { type: "end" };

export function clueKey(categorySlug: string, value: number): string {
  return `${categorySlug}:${value}`;
}

function cue(value: unknown): value is Cue {
  return !!value && typeof value === "object" && typeof (value as Cue).url === "string" &&
    (value as Cue).url.startsWith("/host-audio/") && typeof (value as Cue).ms === "number";
}

function cueMap(value: unknown, check: (item: unknown) => boolean): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(check);
}

const cueList = (item: unknown) => Array.isArray(item) && item.every(cue);

export function validSheet(value: unknown): value is HostSheet {
  if (!value || typeof value !== "object") return false;
  const sheet = value as Record<string, unknown>;
  return typeof sheet.host === "string" && typeof sheet.streamId === "string" &&
    (sheet.status === "preparing" || sheet.status === "ready") &&
    (sheet.recorded === undefined || typeof sheet.recorded === "boolean") &&
    (sheet.intro === undefined || cue(sheet.intro)) &&
    cueMap(sheet.library, cueList) &&
    (sheet.gendered === undefined || (cueMap(sheet.gendered, pools => cueMap(pools, cueList)) &&
      Object.keys(sheet.gendered as object).every(gender => gender === "female" || gender === "male"))) &&
    cueMap(sheet.names, item => !!item && typeof item === "object" &&
      ((item as { pick?: unknown }).pick === undefined || (Array.isArray((item as { pick: unknown[] }).pick) && (item as { pick: unknown[] }).pick.every(cue))) &&
      ((item as { winner?: unknown }).winner === undefined || cue((item as { winner: unknown }).winner)) &&
      [undefined, "female", "male"].includes((item as { gender?: unknown }).gender as string)) &&
    cueMap(sheet.clues, cue) && (sheet.callouts === undefined || cueMap(sheet.callouts, cue)) &&
    (sheet.calloutRate === undefined || (typeof sheet.calloutRate === "number" && sheet.calloutRate >= 0.5 && sheet.calloutRate <= 2)) && cueMap(sheet.puns, cue) && cueMap(sheet.reveals, cue);
}

/** What changed between two TV states, in the order the host should react. */
export function hostEvents(prev: HostSnapshot | null, next: HostSnapshot): HostEvent[] {
  const events: HostEvent[] = [];
  if (!prev && next.phase === "choosing" && next.used === 0 && !next.activeKey) events.push({ type: "start" });
  if (!prev) return events;
  if (next.interludeUntil !== null && next.interludeUntil !== prev.interludeUntil) events.push({ type: "result" });
  if (next.activeKey && next.activeKey !== prev.activeKey) events.push({ type: "clue", key: next.activeKey });
  if (next.phase === "answering" && prev.phase !== "answering") events.push({ type: "buzz" });
  if (next.phase === "ended" && next.interludeUntil === null && !(prev.phase === "ended" && prev.interludeUntil === null)) {
    events.push({ type: "end" });
  }
  return events;
}

/** Library moment for an answer result. Value bands follow lambda/host/hosts.ts LIBRARY_MOMENTS. */
export function resultMoment(result: HostResult, maxValue: number, stolen: boolean): string {
  const share = maxValue > 0 ? result.value / maxValue : 1;
  if (result.outcome === "unanswered") return "nobody";
  if (result.outcome === "correct") {
    if (stolen) return "steal";
    return share <= 0.4 ? "correct_low" : share <= 0.6 ? "correct_mid" : "correct_high";
  }
  if (result.next === "steal") return "wrong_steal";
  return share <= 0.4 ? "wrong_easy" : "wrong_resolved";
}

/** Close when the runner-up is within a fifth of the winner (or a single clue's worth). */
export function finalMoment(scores: number[], maxValue: number): "final_close" | "final_blowout" | null {
  if (scores.length < 2) return null;
  const [first, second] = [...scores].sort((a, b) => b - a);
  return first - second <= Math.max(maxValue, Math.abs(first) * 0.2) ? "final_close" : "final_blowout";
}

/** Picks a cue, preferring ones not yet heard this game. */
export function pickCue(cues: Cue[] | undefined, heard: ReadonlySet<string>, random = Math.random): Cue | undefined {
  if (!cues?.length) return undefined;
  const fresh = cues.filter(item => !heard.has(item.url));
  const pool = fresh.length ? fresh : cues;
  return pool[Math.floor(random() * pool.length)];
}

/**
 * A moment's lines for a line aimed at `playerName`: the neutral pool, plus lines matching that player's gender
 * when the server was sure of it. Unknown or uncertain players only ever get neutral lines.
 */
export function momentCues(sheet: HostSheet | null, moment: string, playerName?: string | null): Cue[] | undefined {
  if (!sheet) return undefined;
  const neutral = sheet.library[moment] ?? [];
  const gender = playerName ? sheet.names[playerName]?.gender : undefined;
  const extra = gender ? sheet.gendered?.[gender]?.[moment] ?? [] : [];
  return extra.length ? [...neutral, ...extra] : sheet.library[moment];
}

/** What plays as a clue appears: the host reading it, or a recorded host's cop-out to the chooser (unheard ones first). */
export function clueCue(
  sheet: HostSheet | null, key: string, heard: ReadonlySet<string>, random = Math.random, chooserName?: string | null,
): Cue | undefined {
  if (!sheet) return undefined;
  return sheet.clues[key] ?? (sheet.recorded ? pickCue(momentCues(sheet, "clue_copout", chooserName), heard, random) : undefined);
}
