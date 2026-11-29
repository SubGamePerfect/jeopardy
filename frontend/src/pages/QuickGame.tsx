import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { API_URL } from "../amplify-config";
import { useCountdown } from "../hooks/useCountdown";
import { useQuickGame } from "../hooks/useQuickGame";
import type { QuickCredentials } from "../hooks/useQuickGame";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ROOM = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function storedCredentials(role: QuickCredentials["role"]): QuickCredentials | null {
  const value = sessionStorage.getItem(`quick-${role}-v1`);
  if (!value) return null;
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Stored game session is invalid.");
  const item = parsed as Record<string, unknown>;
  if (typeof item.roomCode !== "string" || !ROOM.test(item.roomCode) ||
      typeof item.capability !== "string" || !TOKEN.test(item.capability) || item.role !== role) {
    throw new Error("Stored game session is invalid.");
  }
  return { roomCode: item.roomCode, capability: item.capability, role };
}

async function post(path: string, body: object): Promise<unknown> {
  if (!API_URL) throw new Error("Quick-game API is not configured.");
  const result = await fetch(`${API_URL}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data: unknown = await result.json();
  if (!result.ok) {
    const message = data && typeof data === "object" && "message" in data && typeof data.message === "string"
      ? data.message : "The request failed.";
    throw new Error(message);
  }
  return data;
}

function AnswerForm({ connected, send }: { connected: boolean; send: (message: object) => void }) {
  const [answer, setAnswer] = useState("");
  return <form onSubmit={event => {
    event.preventDefault();
    if (!answer.trim()) return;
    send({ action: "QUICK_ANSWER", answer: answer.trim() });
    setAnswer("");
  }} className="flex gap-2 max-w-lg mx-auto">
    <Input aria-label="Your answer" value={answer} maxLength={500} onChange={event => setAnswer(event.target.value)} autoFocus />
    <Button variant="gold" type="submit" disabled={!connected || !answer.trim()}>Answer</Button>
  </form>;
}

export default function QuickGame({ role }: { role: QuickCredentials["role"] }) {
  const [params] = useSearchParams();
  const [initial] = useState(() => {
    try { return { credentials: storedCredentials(role), error: null }; }
    catch (caught) { return { credentials: null, error: caught instanceof Error ? caught.message : "Could not read the saved session." }; }
  });
  const [credentials, setCredentials] = useState<QuickCredentials | null>(initial.credentials);
  const [resume, setResume] = useState<QuickCredentials | null>(null);
  const [room, setRoom] = useState(params.get("room")?.toUpperCase() ?? "");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(initial.error);
  const [invalidSession, setInvalidSession] = useState(!!initial.error);
  const { lobby, game, playerId, deadline, notice, error, connected, send } = useQuickGame(credentials);
  const { secondsLeft } = useCountdown(deadline);

  async function createRoom() {
    setBusy(true);
    setRequestError(null);
    try {
      const key = "quick-display-request-v1";
      const existing = sessionStorage.getItem(key);
      if (existing && !TOKEN.test(existing)) throw new Error("Stored display capability is invalid.");
      const capability = existing ?? randomToken();
      sessionStorage.setItem(key, capability);
      const data = await post("/quick/rooms", { displayCapability: capability });
      if (!data || typeof data !== "object" || !("roomCode" in data) ||
          typeof data.roomCode !== "string" || !ROOM.test(data.roomCode)) throw new Error("Invalid room response.");
      const next = { role: "display" as const, roomCode: data.roomCode, capability };
      sessionStorage.setItem("quick-display-v1", JSON.stringify(next));
      setCredentials(next);
    } catch (caught) {
      setRequestError(caught instanceof Error ? caught.message : "Could not create the room.");
    } finally { setBusy(false); }
  }

  async function joinRoom(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setRequestError(null);
    try {
      const roomCode = room.trim().toUpperCase();
      const displayName = name.trim();
      if (!ROOM.test(roomCode) || !displayName) throw new Error("Enter a valid room code and name.");
      const requestKey = `quick-player-request-v1-${roomCode}`;
      const prior = sessionStorage.getItem(requestKey);
      const nameKey = `${requestKey}-name`;
      const priorName = sessionStorage.getItem(nameKey);
      if (priorName && priorName !== displayName) {
        throw new Error(`Use the original name "${priorName}" to rejoin this room.`);
      }
      const capability = prior ?? randomToken();
      if (!TOKEN.test(capability)) throw new Error("Stored player capability is invalid.");
      sessionStorage.setItem(requestKey, capability);
      sessionStorage.setItem(nameKey, displayName);
      const existingIdentity = localStorage.getItem("quick-browser-identity-v1");
      if (existingIdentity && !TOKEN.test(existingIdentity)) throw new Error("Stored browser identity is invalid.");
      const browserIdentity = existingIdentity ?? randomToken();
      localStorage.setItem("quick-browser-identity-v1", browserIdentity);
      await post(`/quick/rooms/${roomCode}/players`, { playerCapability: capability, browserIdentity, name: displayName });
      const next = { role: "player" as const, roomCode, capability };
      sessionStorage.setItem("quick-player-v1", JSON.stringify(next));
      setCredentials(next);
    } catch (caught) {
      setRequestError(caught instanceof Error ? caught.message : "Could not join the room.");
    } finally { setBusy(false); }
  }

  function leave() {
    try {
      if (role === "display") sessionStorage.removeItem("quick-display-request-v1");
      setResume(credentials);
      setCredentials(null);
      setRequestError(null);
    } catch {
      setRequestError("Could not save your session. Check browser storage and try again.");
    }
  }

  function clearInvalidSession() {
    try {
      sessionStorage.removeItem(`quick-${role}-v1`);
      setInvalidSession(false);
      setRequestError(null);
    } catch {
      setRequestError("Could not clear the saved session. Check browser storage and try again.");
    }
  }

  if (!credentials) return (
    <div className="max-w-md mx-auto px-6 py-16 space-y-6">
      <h1 className="font-display text-4xl font-black text-gold">Quick game</h1>
      <p className="text-outline">{role === "display"
        ? "Create a shared display. Everyone, including you, joins on a separate device."
        : "Join a quick-game room with your name."}</p>
      {requestError && <p role="alert" className="text-red-300">{requestError}</p>}
      {invalidSession && <Button variant="outline" onClick={clearInvalidSession}>Clear invalid saved session</Button>}
      {resume && <p><Button variant="outline" onClick={() => setCredentials(resume)}>
        Resume room {resume.roomCode}
      </Button></p>}
      {role === "display" ? <Button variant="gold" disabled={busy} onClick={createRoom}>Create quick game</Button> :
        <form onSubmit={joinRoom} className="space-y-4">
          <Input aria-label="Room code" value={room} maxLength={4} onChange={event => setRoom(event.target.value.toUpperCase())} placeholder="ROOM CODE" />
          <Input aria-label="Player name" value={name} maxLength={32} onChange={event => setName(event.target.value)} placeholder="Your name" />
          <Button variant="gold" type="submit" disabled={busy}>Join game</Button>
        </form>}
      <p><Link className="text-secondary underline" to="/">Back home</Link></p>
    </div>
  );

  const canChoose = role === "player" && game?.phase === "choosing" && game.chooserId === playerId;
  const canBuzz = role === "player" && game?.phase === "buzzing" && !!playerId && !game.failedPlayerIds.includes(playerId);
  const canAnswer = role === "player" && game?.phase === "answering" && game.buzzedPlayerId === playerId;
  const activeCategory = game?.active && game.board.find(category => category.slug === game.active?.categorySlug);
  const joinUrl = `${window.location.origin}/quick/join?room=${credentials.roomCode}`;

  return (
    <main className="max-w-6xl mx-auto px-4 py-8 space-y-6">
      <header className="flex flex-wrap justify-between items-center gap-3">
        <h1 className="font-display text-3xl font-black text-gold">Quick game: {credentials.roomCode}</h1>
        <div className="flex gap-3 items-center">
          <span className="text-sm text-outline">{connected ? "Connected" : "Reconnecting..."}</span>
          <Button variant="outline" onClick={leave}>Leave</Button>
        </div>
      </header>
      {(requestError || error) && <p role="alert" className="text-red-300">{requestError || error}</p>}
      {notice && <p aria-live="polite" className="text-secondary">{notice}</p>}
      {!game ? (
        <section className="space-y-4">
          {role === "display" && <p className="text-on-surface">Players join at <span className="text-secondary break-all">{joinUrl}</span></p>}
          <h2 className="font-display text-xl text-gold">Players</h2>
          <ul className="text-on-surface">{lobby?.players.map(player =>
            <li key={player.id}>{player.name} {player.connected ? "" : "(disconnected)"}</li>)}</ul>
          {role === "display" && <Button variant="gold" disabled={!connected || !lobby?.players.some(player => player.connected)}
            onClick={() => send({ action: "QUICK_START", capability: credentials.capability })}>Generate and start</Button>}
          {role === "player" && <p className="text-outline">Waiting for the display to start the game.</p>}
        </section>
      ) : (
        <>
          <div className="flex flex-wrap gap-4 text-on-surface">
            {game.players.map(player => <span key={player.id}>{player.name}: ${player.score}{!player.connected && " (offline)"}</span>)}
          </div>
          {game.phase === "ended" ? <h2 className="text-3xl text-gold">Game over!</h2> : (
            <p className="text-outline">
              {game.phase === "choosing" ? `${game.players.find(player => player.id === game.chooserId)?.name ?? "Waiting for a player"} chooses a clue` :
                game.phase === "buzzing" ? "Buzz in to answer" : "Waiting for the answer"}
              {secondsLeft !== null && ` — ${secondsLeft}s`}
            </p>
          )}
          {game.active ? <section className="rounded-2xl bg-navy-3 p-8 text-center space-y-4">
            {activeCategory ? <h2 className="text-secondary text-xl font-bold">{activeCategory.name}</h2> :
              <p role="alert" className="text-red-300">The active category is unavailable. Reconnecting may help.</p>}
            <p className="text-gold text-3xl font-bold">{game.active.clue}</p>
            <p className="text-outline">${game.active.value}</p>
            {canBuzz && <Button variant="gold" disabled={!connected} onClick={() => send({ action: "QUICK_BUZZ" })}>Buzz in</Button>}
            {canAnswer && <AnswerForm connected={connected} send={send} />}
          </section> : game.revealedAnswer && <p className="text-xl text-secondary">Answer: {game.revealedAnswer}</p>}
          <div className="grid grid-cols-5 gap-1 sm:gap-3">
            {game.board.map(category => <div key={category.slug} className="space-y-1">
              <h3 className="bg-navy-3 p-2 text-center text-xs sm:text-base font-bold text-gold break-words min-h-14">{category.name}</h3>
              {category.questions.map(question => <button key={question.value}
                className="w-full bg-navy-3 text-gold font-bold p-3 disabled:opacity-40"
                disabled={!connected || !canChoose || question.used}
                onClick={() => send({ action: "QUICK_SELECT", categorySlug: category.slug, value: question.value })}>
                {question.used ? "—" : `$${question.value}`}
              </button>)}
            </div>)}
          </div>
        </>
      )}
    </main>
  );
}
