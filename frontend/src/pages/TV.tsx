import { useEffect, useMemo, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { useGameSocket } from "../hooks/useGameSocket";
import { useCountdown } from "../hooks/useCountdown";

import { cn } from "@/lib/utils";
import { TimerBar, VALUES, WinnerRevealTV } from "@/components/TVParts";
import { QuickTV } from "@/components/quick/QuickTV";
import { storedDisplayCredentials } from "@/lib/quickGame";
import { JoinQR } from "@/components/JoinQR";
import TVJoin from "./TVJoin";
import { Trophy, Loader2, WifiOff } from "lucide-react";

function HostedTV() {
  const [searchParams] = useSearchParams();
  const roomCode = searchParams.get("room");
  const { state, connect } = useGameSocket();

  const clueTextRef = useRef<HTMLParagraphElement>(null);
  const clueCardBodyRef = useRef<HTMLDivElement>(null);

  // Auto-fit clue text: binary-search for the largest font size that fits the card.
  // Deferred into rAF so the flex-1 layout is painted before we measure clientHeight.
  useEffect(() => {
    const text = clueTextRef.current;
    const card = clueCardBodyRef.current;
    if (!text || !card) return;

    const fit = () => {
      if (!text || !card || card.clientHeight === 0) return;
      // Padding inside the card (p-8 = 32px each side)
      const available = card.clientHeight - 64;
      let lo = 12,
        hi = 80;
      text.style.fontSize = `${hi}px`;
      while (lo < hi - 1) {
        const mid = Math.round((lo + hi) / 2);
        text.style.fontSize = `${mid}px`;
        if (text.scrollHeight <= available) lo = mid;
        else hi = mid;
      }
      text.style.fontSize = `${lo}px`;
    };

    const raf = requestAnimationFrame(fit);
    return () => cancelAnimationFrame(raf);
  }, [state.activeQuestion?.clue]);

  const { secondsLeft: buzzSecondsLeft, totalSeconds: buzzTotalSeconds } =
    useCountdown(state.buzzDeadline);
  const { secondsLeft: stealSecondsLeft, totalSeconds: stealTotalSeconds } =
    useCountdown(state.stealDeadline);
  const {
    secondsLeft: questionSecondsLeft,
    totalSeconds: questionTotalSeconds,
  } = useCountdown(state.questionDeadline);

  useEffect(() => {
    if (roomCode) {
      connect(roomCode, "__tv__", false, "tv");
    }
  }, [roomCode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Broadcast a heartbeat every 5 s so the host page knows this tab is alive.
  useEffect(() => {
    const channel = new BroadcastChannel("jeopardy-tv-status");
    channel.postMessage({ type: "tv-heartbeat" });
    const id = setInterval(
      () => channel.postMessage({ type: "tv-heartbeat" }),
      5_000,
    );
    const onUnload = () => channel.postMessage({ type: "tv-closed" });
    window.addEventListener("beforeunload", onUnload);
    return () => {
      clearInterval(id);
      window.removeEventListener("beforeunload", onUnload);
      channel.postMessage({ type: "tv-closed" });
      channel.close();
    };
  }, []);

  if (!roomCode) {
    return (
      <div className="flex items-center justify-center min-h-screen text-white/40 text-2xl">
        No room code provided
      </div>
    );
  }

  const isStealPhase =
    state.stealDeadline !== null && !state.buzzedPlayer && state.activeQuestion;
  const isLobby = state.phase === "lobby";

  return (
    <div className={cn("h-screen overflow-hidden flex flex-col bg-navy", isLobby && "pt-16")}>
      {/* Ambient background blobs */}
      <div className="fixed inset-0 pointer-events-none z-0 overflow-hidden">
        <div className="absolute -top-24 -left-24 w-[500px] h-[500px] bg-secondary/5 rounded-full blur-[120px]" />
        <div className="absolute top-1/3 -right-32 w-[400px] h-[400px] bg-tertiary/5 rounded-full blur-[100px]" />
        <div className="absolute bottom-0 left-1/3 w-[400px] h-[400px] bg-gold/5 rounded-full blur-[120px]" />
      </div>

      {state.isReconnecting && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 rounded-full border border-yellow-500/30 bg-yellow-900/80 text-yellow-300 px-6 py-3 text-sm flex items-center gap-2 backdrop-blur">
          <WifiOff className="w-4 h-4 shrink-0" />
          Reconnecting…
          <Loader2 className="w-4 h-4 animate-spin" />
        </div>
      )}

      {!isLobby && (
        <header className="relative z-10 shrink-0 flex items-center justify-between px-6 py-3">
          <div className="bg-[#22103a] border border-outline-variant/20 px-4 py-1.5 rounded-full flex items-center gap-2">
            <span className="text-[10px] font-bold text-secondary tracking-widest uppercase">
              ROOM
            </span>
            <span className="font-display font-black text-sm text-gold tracking-widest">
              {roomCode}
            </span>
          </div>
          <span className="font-display font-black italic text-gold text-xl uppercase tracking-tight drop-shadow-glow">
            JEOPARDY!
          </span>
        </header>
      )}

      {/* Scoreboard strip — shown on board only, hidden during clue view */}
      {state.players.length > 0 && !state.activeQuestion && (
        <section className="relative z-10 shrink-0 flex flex-wrap justify-center gap-3 px-6 pb-3">
          {state.players.map((p, i) => {
            const ROTATIONS = [
              "-rotate-1",
              "rotate-1",
              "-rotate-2",
              "rotate-2",
              "rotate-1",
              "-rotate-1",
            ];
            const ICONS = ["🚀", "🐱", "🤖", "🎉", "💀", "🦊", "🌟", "🎮"];
            const ICON_BG = [
              "bg-secondary/20",
              "bg-tertiary/20",
              "bg-gold/20",
              "bg-emerald-500/20",
              "bg-red-500/20",
              "bg-purple-500/20",
              "bg-orange-500/20",
              "bg-blue-500/20",
            ];
            const score = state.scores[p.connId] ?? 0;
            const isBuzzed = state.buzzedPlayer?.playerId === p.connId;
            const isFailed = state.failedBuzzPlayers.includes(p.connId);
            return (
              <div
                key={p.connId}
                className={cn(
                  "bg-[#291543]/60 backdrop-blur-md px-6 py-3 rounded-xl border flex items-center gap-4 transition-all",
                  ROTATIONS[i % ROTATIONS.length],
                  isBuzzed
                    ? "border-gold/40 shadow-[0_0_30px_rgba(255,254,172,0.1)]"
                    : isFailed
                      ? "border-red-500/20"
                      : "border-outline-variant/20",
                )}
              >
                {/* Avatar icon */}
                <div
                  className={cn(
                    "w-12 h-12 rounded-lg flex items-center justify-center text-2xl shrink-0 relative overflow-hidden",
                    ICON_BG[i % ICON_BG.length],
                  )}
                >
                  <div className="absolute inset-0 glossy-overlay" />
                  <span>{ICONS[i % ICONS.length]}</span>
                </div>
                <div>
                  <p className="text-[10px] font-black uppercase tracking-tighter text-on-surface-variant leading-none mb-0.5">
                    {p.playerName}
                  </p>
                  <p
                    className={cn(
                      "font-display text-2xl font-black tracking-tighter",
                      isBuzzed
                        ? "text-gold drop-shadow-glow"
                        : isFailed
                          ? "text-red-400"
                          : score < 0
                            ? "text-red-400"
                            : "text-gold",
                    )}
                  >
                    {score < 0
                      ? `-$${Math.abs(score).toLocaleString()}`
                      : `$${score.toLocaleString()}`}
                  </p>
                </div>
              </div>
            );
          })}
        </section>
      )}

      {/* Lobby */}
      {isLobby && (
        <div className="relative z-10 flex-1 flex flex-col items-center justify-center gap-10">
          <p className="font-display font-black italic text-7xl uppercase tracking-tight text-gold drop-shadow-[0_0_40px_rgba(255,254,172,0.5)] animate-[glow-text-gold_3s_ease-in-out_infinite]">
            JEOPARDY!
          </p>
          {/* Room code */}
          <div className="relative group">
            <div className="absolute -inset-1 bg-linear-to-r from-secondary via-gold to-tertiary rounded-2xl blur opacity-30" />
            <div className="relative bg-[#22103a] border border-outline-variant/20 px-10 py-6 rounded-2xl flex flex-col items-center neon-border-glow">
              <span className="text-outline text-xs font-display font-bold uppercase tracking-widest mb-3">
                Room Code
              </span>
              <div className="flex gap-4">
                {(roomCode ?? "").split("").map((ch, i) => (
                  <span
                    key={i}
                    className="font-display text-8xl font-black text-gold tracking-tighter drop-shadow-glow"
                  >
                    {ch}
                  </span>
                ))}
              </div>
            </div>
            {roomCode && <JoinQR roomCode={roomCode} />}
          </div>
          <p className="text-on-surface-variant text-lg font-display font-bold uppercase tracking-widest">
            {state.players.length} player{state.players.length !== 1 ? "s" : ""}{" "}
            joined
          </p>
          <Loader2 className="w-10 h-10 text-secondary/40 animate-spin" />
        </div>
      )}

      {/* Board */}
      {state.phase === "active" && !state.activeQuestion && (
        <div className="relative z-10 flex-1 min-h-0 flex gap-4 px-28 pb-28 pt-4">
          {state.board.map((cat, i) => {
            const TILTS = [
              "-rotate-2",
              "rotate-1",
              "-rotate-1",
              "rotate-2",
              "rotate-1",
              "-rotate-2",
            ];
            return (
              <div key={cat.slug} className="flex-1 flex flex-col gap-3">
                {/* Category header */}
                <div
                  className={cn(
                    "shrink-0 h-24 flex items-center justify-center text-center px-3 py-2 bg-[#301a4d] rounded-[2rem] shadow-lg mb-1",
                    TILTS[i % TILTS.length],
                  )}
                >
                  <h3 className="font-display font-extrabold text-xs md:text-sm text-gold uppercase leading-tight tracking-tight">
                    {cat.name}
                  </h3>
                </div>
                {/* Value tiles */}
                {VALUES.map((val) => {
                  const key = `${cat.slug}#${val}`;
                  const used = state.usedQuestions.includes(key);
                  return (
                    <div
                      key={val}
                      className={cn(
                        "flex-1 rounded-[2.5rem] flex items-center justify-center relative overflow-hidden transition-all",
                        used
                          ? "bg-[#1b0a31] border border-outline-variant/10 opacity-30"
                          : "bg-[#291543] border border-secondary/10 neon-border-glow",
                      )}
                    >
                      {!used && (
                        <>
                          <div className="absolute inset-0 glossy-overlay" />
                          <span className="font-display font-black text-2xl md:text-3xl text-secondary drop-shadow-[0_0_10px_rgba(0,227,253,0.5)]">
                            ${val}
                          </span>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}

      {/* Active question — Clue View */}
      {state.phase === "active" && state.activeQuestion && (
        <div className="relative z-10 flex-1 min-h-0 flex flex-col items-center px-6 pt-4 pb-4 gap-4 overflow-hidden animate-[slide-up_0.3s_ease-out]">
          {/* Ambient glow behind card */}
          <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-full h-full bg-gold/5 blur-[120px] rounded-full pointer-events-none" />

          {/* Category pill */}
          <div className="shrink-0 text-center">
            <span className="font-display font-extrabold text-tertiary tracking-[0.2em] text-xs uppercase mb-2 block">
              CATEGORY
            </span>
            <div className="inline-block px-6 py-2 bg-[#301a4d]/60 backdrop-blur-md rounded-lg -rotate-1 border-b-4 border-tertiary">
              <h2 className="font-display font-bold text-on-surface text-xl tracking-tight uppercase">
                {state.activeQuestion.categoryName}
              </h2>
            </div>
          </div>

          {/* Clue card — flex-1 so it fills remaining space between category and buzz */}
          <div className="relative flex-1 min-h-0 w-full max-w-5xl">
            {/* Corner accents */}
            <div className="absolute top-0 left-0 w-16 h-16 border-t-4 border-l-4 border-gold/50 rounded-tl-2xl z-10" />
            <div className="absolute bottom-0 right-0 w-16 h-16 border-b-4 border-r-4 border-gold/50 rounded-br-2xl z-10" />
            {/* Value badge */}
            <div className="absolute -top-5 -right-5 bg-gold text-navy font-display font-black text-2xl px-6 py-2 rounded-full rotate-6 shadow-xl z-10">
              ${state.activeQuestion.value}
            </div>
            <div
              ref={clueCardBodyRef}
              className="h-full bg-[#291543]/60 backdrop-blur-2xl rounded-2xl p-8 text-center border border-white/5 shadow-[0_40px_100px_rgba(0,0,0,0.6)] flex items-center justify-center overflow-hidden"
            >
              <p
                ref={clueTextRef}
                className="font-display font-extrabold leading-tight text-white drop-shadow-[0_2px_15px_rgba(255,255,255,0.2)]"
                style={{ fontSize: "3.75rem" }}
              >
                {state.activeQuestion.clue}
              </p>
            </div>
          </div>

          {/* Revealed answer + buzz — pinned at bottom, shrink-0 */}
          <div className="shrink-0 w-full max-w-5xl flex flex-col items-center gap-3">
            {/* Revealed answer */}
            {state.revealedAnswer && (
              <div
                className={cn(
                  "w-full rounded-xl border px-8 py-4 text-xl font-semibold backdrop-blur text-center",
                  state.revealedAnswer.wasCorrect
                    ? "border-emerald-500/30 bg-emerald-900/20 text-emerald-300"
                    : "border-red-500/30 bg-red-900/20 text-red-300",
                )}
              >
                {state.revealedAnswer.wasCorrect
                  ? `✓ ${state.revealedAnswer.correctPlayerName} got it right!`
                  : "✗ Nobody got it right."}
                {" — "}
                {state.revealedAnswer.answer}
              </div>
            )}

            {/* Buzz / steal / waiting */}
            <div className="w-full flex flex-col items-center gap-4 max-w-xl">
              {state.buzzedPlayer ? (
                <>
                  <div className="font-display text-3xl font-bold text-gold animate-[pulse-gold_2s_ease-in-out_infinite] rounded-2xl border border-gold/30 bg-gold/10 px-10 py-6 text-center w-full">
                    ⚡ {state.buzzedPlayer.playerName}
                  </div>
                  {state.buzzDeadline && (
                    <TimerBar
                      secondsLeft={buzzSecondsLeft}
                      totalSeconds={buzzTotalSeconds}
                      label="Time to answer"
                      color="gold"
                    />
                  )}
                </>
              ) : isStealPhase ? (
                <>
                  <div className="font-display text-2xl font-semibold text-yellow-400">
                    Steal opportunity!
                  </div>
                  <TimerBar
                    secondsLeft={stealSecondsLeft}
                    totalSeconds={stealTotalSeconds}
                    label="Steal window"
                    color="yellow"
                  />
                </>
              ) : !state.revealedAnswer ? (
                <>
                  {questionSecondsLeft !== null && (
                    <TimerBar
                      secondsLeft={questionSecondsLeft}
                      totalSeconds={questionTotalSeconds}
                      label="Time to buzz"
                      color="cyan"
                    />
                  )}
                  <p className="text-on-surface-variant text-xl animate-pulse font-display tracking-wider uppercase text-sm">
                    Waiting for buzz…
                  </p>
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* Ended */}
      {state.phase === "ended" &&
        state.finalScores &&
        (state.isAllQuestionsComplete ? (
          <WinnerRevealTV
            finalScores={state.finalScores}
            players={state.players}
          />
        ) : (
          <div className="relative z-10 flex-1 flex flex-col items-center justify-center gap-6 animate-[slide-up_0.4s_ease-out] px-6">
            <Trophy className="w-20 h-20 text-gold drop-shadow-[0_0_40px_rgba(255,254,172,0.6)] animate-[pulse-gold_2s_ease-in-out_infinite]" />
            <h2 className="font-display text-6xl font-black italic uppercase tracking-tight text-gold drop-shadow-[0_0_30px_rgba(255,254,172,0.4)]">
              Game Over!
            </h2>
            <div className="flex gap-4 flex-wrap justify-center mt-8">
              {Object.entries(state.finalScores)
                .sort(([, a], [, b]) => b - a)
                .map(([connId, score], i) => {
                  const player = state.players.find((p) => p.connId === connId);
                  return (
                    <div
                      key={connId}
                      className={cn(
                        "flex flex-col items-center p-6 rounded-2xl border min-w-[140px] backdrop-blur-md",
                        i === 0
                          ? "border-gold/40 bg-[#291543] shadow-[0_0_40px_rgba(255,254,172,0.15)]"
                          : "border-outline-variant/20 bg-[#22103a]",
                      )}
                    >
                      <span className="text-4xl mb-2">
                        {i === 0 ? "🏆" : `#${i + 1}`}
                      </span>
                      <span className="font-display font-bold text-lg text-on-surface">
                        {player?.playerName ?? connId}
                      </span>
                      <span
                        className={cn(
                          "font-display text-3xl font-black mt-1",
                          i === 0
                            ? "text-gold drop-shadow-glow"
                            : "text-on-surface-variant",
                        )}
                      >
                        ${score}
                      </span>
                    </div>
                  );
                })}
            </div>
          </div>
        ))}

      {/* Idle — waiting for connection */}
      {state.phase === "idle" && (
        <div className="relative z-10 flex-1 flex items-center justify-center text-on-surface-variant font-display uppercase tracking-widest text-sm gap-3">
          <Loader2 className="w-6 h-6 animate-spin text-secondary/60" />
          Connecting to room {roomCode}…
        </div>
      )}
    </div>
  );
}

export default function TV() {
  const [searchParams] = useSearchParams();
  const roomCode = searchParams.get("room")?.toUpperCase() ?? null;
  // Quick rooms are displayed by the tab that created them during setup.
  const quick = useMemo(() => (roomCode ? storedDisplayCredentials(roomCode) : null), [roomCode]);
  if (!roomCode) return <TVJoin />;
  if (quick) return <QuickTV credentials={quick} />;
  return <HostedTV />;
}
