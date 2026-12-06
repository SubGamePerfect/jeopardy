import { API_URL } from "../amplify-config";
import { apiFetch } from "../api";
import type { QuickCredentials } from "../hooks/useQuickGame";
import type { GameConfig } from "../types";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const ROOM_CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;
/** Must match NOT_QUICK_ROOM in lambda/game/quick-lobby.ts. */
const NOT_QUICK_ROOM = "Room is not a quick game";

export interface QuickSettings {
  buzzSeconds: number;
  answerSeconds: number;
  stealSeconds: number;
  wrongAnswerPenalty: boolean;
  /** Generated boards only. */
  difficulty?: "party" | "classic";
  /** Voiced host id, or "none". */
  host?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Quick games have no host to pace them, so every timer is always on. */
export function quickSettingsFromConfig(config: GameConfig): QuickSettings {
  return {
    buzzSeconds: clamp(config.questionTimer.seconds, 5, 120),
    answerSeconds: clamp(config.buzzInTimer.seconds, 5, 120),
    stealSeconds: clamp(config.stealTimer.seconds, 5, 60),
    wrongAnswerPenalty: config.wrongAnswerPenalty === "subtract",
  };
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

class QuickRequestError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function post(path: string, body: object): Promise<unknown> {
  if (!API_URL) throw new Error("Quick-game API is not configured.");
  const result = await fetch(`${API_URL}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data: unknown = await result.json().catch(() => null);
  if (!result.ok) {
    const message = data && typeof data === "object" && "message" in data && typeof data.message === "string"
      ? data.message : "The request failed.";
    throw new QuickRequestError(message, result.status);
  }
  return data;
}

function storedToken(storage: Storage, key: string): string {
  const existing = storage.getItem(key);
  if (existing && TOKEN.test(existing)) return existing;
  const token = randomToken();
  storage.setItem(key, token);
  return token;
}

/** Returns the display credentials saved in this tab for the given room, if any. */
export function storedDisplayCredentials(roomCode: string): QuickCredentials | null {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem("quick-display-v1") ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const item = parsed as Record<string, unknown>;
    if (item.role !== "display" || item.roomCode !== roomCode ||
        typeof item.capability !== "string" || !TOKEN.test(item.capability)) return null;
    return { role: "display", roomCode, capability: item.capability,
      ...(typeof item.boardTitle === "string" ? { boardTitle: item.boardTitle } : {}),
      ...(typeof item.setId === "string" ? { setId: item.setId } : {}),
      ...(typeof item.host === "string" ? { host: item.host } : {}) };
  } catch {
    return null;
  }
}

export async function createQuickRoom(
  settings: QuickSettings, savedSet?: { setId: string; title: string },
): Promise<QuickCredentials> {
  // A fresh capability per setup so each confirmed setup gets its own room and settings.
  const capability = randomToken();
  const body = { displayCapability: capability, settings };
  const data: unknown = savedSet
    ? await apiFetch(`/sets/${encodeURIComponent(savedSet.setId)}/host-for-me`, { method: "POST", body: JSON.stringify(body) })
    : await post("/quick/rooms", body);
  if (!data || typeof data !== "object" || !("roomCode" in data) ||
      typeof data.roomCode !== "string" || !ROOM_CODE.test(data.roomCode)) throw new Error("Invalid room response.");
  const credentials = { role: "display" as const, roomCode: data.roomCode, capability,
    ...(savedSet ? { boardTitle: savedSet.title, setId: savedSet.setId } : {}),
    ...(settings.host && settings.host !== "none" ? { host: settings.host } : {}) };
  sessionStorage.setItem("quick-display-v1", JSON.stringify(credentials));
  return credentials;
}

/** The room's host cue sheet, or null when the host isn't prepared (yet). */
export async function fetchHostSheet(credentials: QuickCredentials): Promise<unknown> {
  try {
    const data = await post(`/quick/rooms/${credentials.roomCode}/host`, { displayCapability: credentials.capability });
    return data && typeof data === "object" && "sheet" in data ? data.sheet : null;
  } catch (error) {
    if (error instanceof QuickRequestError && error.status === 404) return null;
    throw error;
  }
}

/** Renders (or reuses) the host saying a resolved clue's answer. */
export async function fetchHostReveal(credentials: QuickCredentials, categorySlug: string, value: number): Promise<unknown> {
  const data = await post(`/quick/rooms/${credentials.roomCode}/host/reveal`,
    { displayCapability: credentials.capability, categorySlug, value });
  return data && typeof data === "object" && "cue" in data ? data.cue : null;
}

/**
 * Joins a quick room. Resolves to null when the code belongs to a hosted game,
 * so the caller can continue with the hosted join flow.
 */
export async function joinQuickRoom(roomCode: string, name: string): Promise<QuickCredentials | null> {
  const requestKey = `quick-player-request-v1-${roomCode}`;
  const nameKey = `${requestKey}-name`;
  const priorName = sessionStorage.getItem(nameKey);
  // A different name in the same tab is a new player, so it needs a new capability.
  if (priorName !== name) {
    sessionStorage.removeItem(requestKey);
    sessionStorage.setItem(nameKey, name);
  }
  const capability = storedToken(sessionStorage, requestKey);
  const browserIdentity = storedToken(localStorage, "quick-browser-identity-v1");
  try {
    await post(`/quick/rooms/${roomCode}/players`, { playerCapability: capability, browserIdentity, name });
  } catch (error) {
    if (error instanceof QuickRequestError && error.status === 404 && error.message === NOT_QUICK_ROOM) return null;
    throw error;
  }
  const credentials = { role: "player" as const, roomCode, capability };
  sessionStorage.setItem("quick-player-v1", JSON.stringify(credentials));
  return credentials;
}
