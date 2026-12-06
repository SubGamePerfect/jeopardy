import { useCallback, useEffect, useRef, useState } from "react";
import { WS_URL } from "../amplify-config";
import { applyQuickEventPage } from "./quickEventReplay";
import type { QuickEvent, QuickEventReplay } from "./quickEventReplay";

export interface QuickCredentials {
  roomCode: string;
  role: "display" | "player";
  capability: string;
  boardTitle?: string;
  /** The saved set a Host-for-me room was created from. */
  setId?: string;
  /** Voiced host chosen at setup (display only). */
  host?: string;
}

export interface QuickState {
  phase: "choosing" | "buzzing" | "answering" | "ended";
  board: { name: string; slug: string; questions: { value: number; used: boolean }[] }[];
  players: { id: string; name: string; score: number; connected: boolean }[];
  chooserId: string | null;
  active: { categorySlug: string; value: number; clue: string } | null;
  buzzedPlayerId: string | null;
  failedPlayerIds: string[];
  revealedAnswer: string | null;
}

export interface QuickInterlude {
  outcome: "correct" | "incorrect" | "unanswered";
  next: "steal" | "board" | "end";
  value: number;
  until: number;
  playerId?: string;
  playerName?: string;
  scoreDelta?: number;
  answer?: string;
}

/** Longest a result moment is shown, which bounds the effect of a skewed device clock. */
const MAX_INTERLUDE_MS = 6000;
/** Longest a category callout can hold the buzzer closed. */
const MAX_CALLOUT_MS = 8000;

type Lobby = { revision: number; players: { id: string; name: string; connected: boolean }[] };
type Sync = { state: QuickState; revision: number; playerId: string | null; deadline: number | null;
  interlude?: QuickInterlude | null; buzzOpensInMs?: number; events: QuickEvent[]; nextSequence: number; latestSequence: number };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validState(value: unknown): value is QuickState {
  if (!object(value) || !["choosing", "buzzing", "answering", "ended"].includes(String(value.phase)) ||
      !Array.isArray(value.board) || !Array.isArray(value.players) || !Array.isArray(value.failedPlayerIds) ||
      !value.failedPlayerIds.every((id: unknown) => typeof id === "string") ||
      !(value.chooserId === null || typeof value.chooserId === "string") ||
      !(value.buzzedPlayerId === null || typeof value.buzzedPlayerId === "string") ||
      !(value.revealedAnswer === null || typeof value.revealedAnswer === "string")) return false;
  return value.board.every((category: unknown) => object(category) && typeof category.name === "string" &&
    typeof category.slug === "string" && Array.isArray(category.questions) &&
    category.questions.every((question: unknown) => object(question) && typeof question.value === "number" &&
      typeof question.used === "boolean")) &&
    value.players.every((player: unknown) => object(player) && typeof player.id === "string" &&
      typeof player.name === "string" && typeof player.score === "number" && typeof player.connected === "boolean") &&
    (value.active === null || (object(value.active) && typeof value.active.categorySlug === "string" &&
      typeof value.active.value === "number" && typeof value.active.clue === "string"));
}

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validDeadline(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function validInterlude(value: unknown): value is QuickInterlude | null | undefined {
  if (value === undefined || value === null) return true;
  return object(value) && ["correct", "incorrect", "unanswered"].includes(String(value.outcome)) &&
    ["steal", "board", "end"].includes(String(value.next)) && typeof value.value === "number" &&
    typeof value.until === "number" && Number.isFinite(value.until) &&
    (value.playerId === undefined || typeof value.playerId === "string") &&
    (value.playerName === undefined || typeof value.playerName === "string") &&
    (value.scoreDelta === undefined || typeof value.scoreDelta === "number") &&
    (value.answer === undefined || typeof value.answer === "string");
}

function validLobby(value: unknown): value is Lobby {
  return object(value) && validRevision(value.revision) && Array.isArray(value.players) && value.players.every((player: unknown) =>
    object(player) && typeof player.id === "string" && typeof player.name === "string" &&
    typeof player.connected === "boolean");
}

function validSync(value: unknown): value is Sync {
  return object(value) && validState(value.state) && validRevision(value.revision) &&
    (value.playerId === null || typeof value.playerId === "string") && validDeadline(value.deadline) &&
    validInterlude(value.interlude) &&
    (value.buzzOpensInMs === undefined || (typeof value.buzzOpensInMs === "number" && Number.isFinite(value.buzzOpensInMs))) &&
    validRevision(value.nextSequence) && validRevision(value.latestSequence) && Array.isArray(value.events) &&
    value.events.every((event: unknown) => object(event) && validRevision(event.sequence) && event.sequence > 0 &&
      typeof event.type === "string" && (event.playerName === undefined || typeof event.playerName === "string") &&
      (event.answer === undefined || typeof event.answer === "string") &&
      (event.type !== "answer_incorrect" || typeof event.playerName === "string") &&
      (event.type !== "answer_correct" || (typeof event.playerName === "string" && typeof event.answer === "string")) &&
      (event.type !== "answer_revealed" || typeof event.answer === "string"));
}

export function useQuickGame(credentials: QuickCredentials | null) {
  const [lobby, setLobby] = useState<Lobby | null>(null);
  const [game, setGame] = useState<QuickState | null>(null);
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [deadline, setDeadline] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [interlude, setInterlude] = useState<QuickInterlude | null>(null);
  const [moment, setMoment] = useState<QuickInterlude | null>(null);
  /** Local time buzzing opens on the active clue (a voiced host calls out its category first), or null once open. */
  const [buzzOpensAt, setBuzzOpensAt] = useState<{ clue: string; at: number } | null>(null);
  const [callout, setCallout] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const socket = useRef<WebSocket | null>(null);
  const replay = useRef<QuickEventReplay>({ cursor: 0, latestSequence: 0, notice: null });
  const revision = useRef(-1);
  const lobbyRevision = useRef(-1);
  const started = useRef(false);

  const send = useCallback((message: object) => {
    if (socket.current?.readyState !== WebSocket.OPEN) {
      setError("Connection unavailable. Reconnecting...");
      return;
    }
    setError(null);
    socket.current.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    if (!credentials) return;
    let stopped = false;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let attempts = 0;
    replay.current = { cursor: 0, latestSequence: 0, notice: null };
    revision.current = -1;
    lobbyRevision.current = -1;
    started.current = false;
    setLobby(null);
    setGame(null);
    setPlayerId(null);
    setDeadline(null);
    setInterlude(null);
    setBuzzOpensAt(null);
    setConnected(false);
    setNotice(null);
    setError(null);
    const sync = (ws: WebSocket) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ action: "QUICK_SYNC", afterSequence: replay.current.cursor }));
    };
    const open = () => {
      const url = new URL(WS_URL);
      url.searchParams.set("roomCode", credentials.roomCode);
      url.searchParams.set("role", `quick-${credentials.role}`);
      url.searchParams.set("capability", credentials.capability);
      const ws = new WebSocket(url);
      socket.current = ws;
      ws.onopen = () => {
        if (stopped || socket.current !== ws) return;
        attempts = 0;
        setConnected(true);
        setError(null);
        sync(ws);
        poll = setInterval(() => sync(ws), 1500);
      };
      ws.onmessage = event => {
        if (stopped || socket.current !== ws) return;
        let response: unknown;
        try {
          response = JSON.parse(String(event.data)) as unknown;
        } catch {
          setError("The server sent an invalid response.");
          return;
        }
        if (!object(response) || typeof response.action !== "string") {
          setError("The server sent an invalid response.");
          return;
        }
        if (response.action === "QUICK_LOBBY" && !started.current) {
          if (!validLobby(response.payload)) { setError("The server sent an invalid lobby."); return; }
          if (response.payload.revision >= lobbyRevision.current) {
            lobbyRevision.current = response.payload.revision;
            setLobby(response.payload);
          }
        } else if (response.action === "QUICK_STATE") {
          if (!validSync(response.payload)) { setError("The server sent an invalid game state."); return; }
          const payload = response.payload;
          let nextReplay: QuickEventReplay;
          try {
            nextReplay = applyQuickEventPage(replay.current, payload);
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : "The server sent invalid game updates.");
            return;
          }
          replay.current = nextReplay;
          if (nextReplay.cursor === nextReplay.latestSequence) {
            setError(current => current === "Game updates are incomplete; retrying sync." ||
              current === "Invalid game event page." ? null : current);
          }
          if (payload.revision >= revision.current) {
            revision.current = payload.revision;
            started.current = true;
            setGame(payload.state);
            setPlayerId(payload.playerId);
            setDeadline(payload.deadline);
            setInterlude(current => current?.until === payload.interlude?.until ? current : payload.interlude ?? null);
            const clue = payload.state.active ? `${payload.state.active.categorySlug}:${payload.state.active.value}` : null;
            const opensIn = Math.min(Math.max(payload.buzzOpensInMs ?? 0, 0), MAX_CALLOUT_MS);
            // The first sync for a clue sets when it opens; later polls would only add their own latency,
            // except that the TV can open it early once the host's callout has actually finished.
            setBuzzOpensAt(current => !clue ? null : current?.clue === clue ? (opensIn > 0 ? current : null)
              : opensIn > 0 ? { clue, at: Date.now() + opensIn } : null);
          }
          setNotice(nextReplay.cursor === nextReplay.latestSequence ? nextReplay.notice : null);
        } else if (response.action === "QUICK_STARTED") {
          const payload = response.payload;
          if (!object(payload) || !validState(payload.state) ||
              !validRevision(payload.revision) || !validDeadline(payload.deadline) ||
              typeof payload.repeatedParticipantHistory !== "boolean") {
            setError("The server sent an invalid game state.");
            return;
          }
          if (payload.revision >= revision.current) {
            revision.current = payload.revision;
            started.current = true;
            setGame(payload.state);
            setDeadline(payload.deadline);
            if (payload.repeatedParticipantHistory) {
              replay.current.notice = "Some questions may have been seen by a player before.";
              setNotice(replay.current.cursor === replay.current.latestSequence ? replay.current.notice : null);
            }
          }
          sync(ws);
        } else if (response.action === "QUICK_ACTION_APPLIED") {
          sync(ws);
        } else if (response.action === "QUICK_ERROR") {
          setError(object(response.payload) && typeof response.payload.message === "string"
            ? response.payload.message : "The action failed. Try again.");
        }
      };
      ws.onerror = () => {
        if (!stopped && socket.current === ws) setError("Connection failed. Reconnecting...");
      };
      ws.onclose = () => {
        if (stopped || socket.current !== ws) return;
        if (poll) clearInterval(poll);
        setConnected(false);
        setError("Connection lost. Reconnecting...");
        reconnect = setTimeout(open, Math.min(16000, 1000 * 2 ** attempts++));
      };
    };
    try {
      open();
    } catch {
      setError("Quick-game connection configuration is invalid.");
    }
    return () => {
      stopped = true;
      if (reconnect) clearTimeout(reconnect);
      if (poll) clearInterval(poll);
      socket.current?.close();
      socket.current = null;
    };
  }, [credentials]);

  useEffect(() => {
    if (!interlude) { setMoment(null); return; }
    const remaining = Math.min(interlude.until - Date.now(), MAX_INTERLUDE_MS);
    if (remaining <= 0) { setMoment(null); return; }
    setMoment(interlude);
    const timer = setTimeout(() => setMoment(null), remaining);
    return () => clearTimeout(timer);
  }, [interlude]);

  useEffect(() => {
    const remaining = buzzOpensAt ? buzzOpensAt.at - Date.now() : 0;
    if (remaining <= 0) { setCallout(false); return; }
    setCallout(true);
    const timer = setTimeout(() => setCallout(false), remaining);
    return () => clearTimeout(timer);
  }, [buzzOpensAt]);

  return {
    lobby, game, playerId, deadline, interlude: moment, notice, error, connected, send,
    callout, buzzOpensAt: buzzOpensAt?.at ?? null,
  };
}
