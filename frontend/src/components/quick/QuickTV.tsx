import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Home, Loader2, Play, RotateCcw, Sparkles, Volume2, VolumeX, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { JoinQR } from "@/components/JoinQR";
import { ResultMoment } from "@/components/quick/ResultMoment";
import { TimerBar, WinnerRevealTV } from "@/components/TVParts";
import { useCountdown } from "@/hooks/useCountdown";
import { useHostVoice } from "@/hooks/useHostVoice";
import { useQuickGame } from "@/hooks/useQuickGame";
import type { QuickCredentials, QuickState } from "@/hooks/useQuickGame";
import { cn } from "@/lib/utils";

const TILTS = ["-rotate-2", "rotate-1", "-rotate-1", "rotate-2", "rotate-1"];

function playerName(game: QuickState, id: string | null): string | null {
  return game.players.find((player) => player.id === id)?.name ?? null;
}

function Scoreboard({ game }: { game: QuickState }) {
  return (
    <section className="relative z-10 shrink-0 flex flex-wrap justify-center gap-3 px-6 pb-3">
      {game.players.map((player) => {
        const highlighted = player.id === game.buzzedPlayerId || (game.phase === "choosing" && player.id === game.chooserId);
        return (
          <div
            key={player.id}
            className={cn(
              "bg-[#291543]/60 backdrop-blur-md px-6 py-3 rounded-xl border transition-all",
              highlighted ? "border-gold/40 shadow-[0_0_30px_rgba(255,254,172,0.1)]" :
                game.failedPlayerIds.includes(player.id) ? "border-red-500/20" : "border-outline-variant/20",
              !player.connected && "opacity-50",
            )}
          >
            <p className="text-[10px] font-black uppercase tracking-tighter text-on-surface-variant leading-none mb-0.5">
              {player.name}{!player.connected && " (offline)"}
            </p>
            <p className={cn("font-display text-2xl font-black tracking-tighter", player.score < 0 ? "text-red-400" : "text-gold")}>
              {player.score < 0 ? `-$${Math.abs(player.score).toLocaleString()}` : `$${player.score.toLocaleString()}`}
            </p>
          </div>
        );
      })}
    </section>
  );
}

export function QuickTV({ credentials }: { credentials: QuickCredentials }) {
  const { lobby, game, deadline, interlude, notice, error, connected, send, callout, buzzOpensAt } = useQuickGame(credentials);
  const navigate = useNavigate();
  const { secondsLeft, totalSeconds } = useCountdown(deadline);
  const calloutDone = useCallback((key: string) => {
    const split = key.lastIndexOf(":");
    send({ action: "QUICK_CALLOUT_DONE", categorySlug: key.slice(0, split), value: Number(key.slice(split + 1)) });
  }, [send]);
  const voice = useHostVoice(credentials, game, interlude, buzzOpensAt, calloutDone);
  const [starting, setStarting] = useState(false);
  const roomCode = credentials.roomCode;
  const connectedPlayers = lobby?.players.filter((player) => player.connected).length ?? 0;

  useEffect(() => {
    if (error || game) setStarting(false);
  }, [error, game]);

  const activeCategory = game?.active ? game.board.find((category) => category.slug === game.active?.categorySlug) : undefined;

  return (
    <div className={cn("h-screen overflow-hidden flex flex-col bg-navy", !game && "pt-16")}>
      <div className="fixed inset-0 pointer-events-none z-0 overflow-hidden">
        <div className="absolute -top-24 -left-24 w-[500px] h-[500px] bg-secondary/5 rounded-full blur-[120px]" />
        <div className="absolute top-1/3 -right-32 w-[400px] h-[400px] bg-tertiary/5 rounded-full blur-[100px]" />
        <div className="absolute bottom-0 left-1/3 w-[400px] h-[400px] bg-gold/5 rounded-full blur-[120px]" />
      </div>

      {!connected && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 rounded-full border border-yellow-500/30 bg-yellow-900/80 text-yellow-300 px-6 py-3 text-sm flex items-center gap-2 backdrop-blur">
          <WifiOff className="w-4 h-4 shrink-0" />
          Connecting…
          <Loader2 className="w-4 h-4 animate-spin" />
        </div>
      )}

      {game && (
        <header className="relative z-10 shrink-0 flex items-center justify-between px-6 py-3">
          <div className="bg-[#22103a] border border-outline-variant/20 px-4 py-1.5 rounded-full flex items-center gap-2">
            <span className="text-[10px] font-bold text-secondary tracking-widest uppercase">ROOM</span>
            <span className="font-display font-black text-sm text-gold tracking-widest">{roomCode}</span>
          </div>
          <span className="font-display font-black italic text-gold text-xl uppercase tracking-tight drop-shadow-glow">
            JEOPARDY!
          </span>
        </header>
      )}

      {voice.enabled && (
        <button
          type="button"
          onClick={voice.toggleMute}
          aria-label={voice.muted ? "Unmute host" : "Mute host"}
          className={cn(
            "fixed bottom-4 right-4 z-50 rounded-full border px-4 py-2 flex items-center gap-2 text-xs font-display font-bold uppercase tracking-widest backdrop-blur transition-colors",
            voice.blocked && !voice.muted ? "border-gold/40 bg-gold/15 text-gold animate-pulse" : "border-white/10 bg-black/30 text-white/40 hover:text-white/70",
          )}
        >
          {voice.muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          {voice.blocked && !voice.muted ? "Tap to hear the host" : voice.muted ? "Host muted" : "Host"}
        </button>
      )}

      {(error || notice) && (
        <div
          role={error ? "alert" : "status"}
          className={cn(
            "relative z-10 mx-auto mb-3 rounded-xl border px-6 py-2 text-sm",
            error ? "border-red-500/30 bg-red-900/20 text-red-300" : "border-secondary/30 bg-secondary/10 text-secondary",
          )}
        >
          {error ?? notice}
        </div>
      )}

      {!game && (
        <div className="relative z-10 flex-1 flex flex-col items-center justify-center gap-8 px-6">
          <div className="relative">
            <div className="absolute -inset-1 bg-linear-to-r from-secondary via-gold to-tertiary rounded-2xl blur opacity-30" />
            <div className="relative bg-[#22103a] border border-outline-variant/20 px-10 py-6 rounded-2xl flex flex-col items-center neon-border-glow">
              <span className="text-outline text-xs font-display font-bold uppercase tracking-widest mb-3">Room Code</span>
              <div className="flex gap-4">
                {roomCode.split("").map((ch, i) => (
                  <span key={i} className="font-display text-8xl font-black text-gold tracking-tighter drop-shadow-glow">{ch}</span>
                ))}
              </div>
            </div>
            <JoinQR roomCode={roomCode} />
          </div>
          <p className="text-on-surface-variant text-lg text-center">
            Scan the code or go to <span className="text-secondary font-bold">{window.location.host}/tv</span> to join
          </p>
          <div className="flex flex-wrap justify-center gap-3 max-w-3xl">
            {lobby?.players.map((player) => (
              <span
                key={player.id}
                className={cn(
                  "rounded-full border px-4 py-2 font-display font-bold uppercase tracking-wide text-sm",
                  player.connected ? "border-gold/30 bg-gold/10 text-gold" : "border-outline-variant/20 text-outline",
                )}
              >
                {player.name}
              </span>
            ))}
          </div>
          {starting ? (
            <div className="flex items-center gap-3 text-secondary font-display font-bold uppercase tracking-widest">
              <Sparkles className="w-5 h-5 animate-pulse" />
              {credentials.boardTitle ? "Starting your board…" : "Generating your board…"}
            </div>
          ) : (
            <Button
              variant="gold"
              size="xl"
              disabled={!connected || connectedPlayers === 0}
              onClick={() => {
                voice.unlock();
                setStarting(true);
                send({ action: "QUICK_START", capability: credentials.capability });
              }}
              className="gap-3 font-display font-black uppercase tracking-wider rounded-2xl px-10"
            >
              <Play className="w-5 h-5" />
              {connectedPlayers === 0
                ? "Waiting for players to join…"
                : `Start Game · ${connectedPlayers} player${connectedPlayers !== 1 ? "s" : ""} ready`}
            </Button>
          )}
        </div>
      )}

      {game && game.phase !== "ended" && !game.active && (
        <>
          <Scoreboard game={game} />
          <div className="relative z-10 shrink-0 flex flex-col items-center gap-1 pb-2">
            <p className="font-display font-bold uppercase tracking-widest text-secondary text-sm">
              {playerName(game, game.chooserId) ? `${playerName(game, game.chooserId)} picks the next clue` : "Waiting for a player"}
              {secondsLeft !== null && ` · ${secondsLeft}s`}
            </p>
          </div>
          <div className="relative z-10 flex-1 min-h-0 flex gap-4 px-28 pb-28 pt-4">
            {game.board.map((category, i) => (
              <div key={category.slug} className="flex-1 flex flex-col gap-3">
                <div className={cn("shrink-0 h-24 flex items-center justify-center text-center px-3 py-2 bg-[#301a4d] rounded-[2rem] shadow-lg mb-1", TILTS[i % TILTS.length])}>
                  <h3 className="font-display font-extrabold text-xs md:text-sm text-gold uppercase leading-tight tracking-tight">{category.name}</h3>
                </div>
                {category.questions.map((question) => (
                  <div
                    key={question.value}
                    className={cn(
                      "flex-1 rounded-[2.5rem] flex items-center justify-center relative overflow-hidden transition-all",
                      question.used ? "bg-[#1b0a31] border border-outline-variant/10 opacity-30" : "bg-[#291543] border border-secondary/10 neon-border-glow",
                    )}
                  >
                    {!question.used && (
                      <>
                        <div className="absolute inset-0 glossy-overlay" />
                        <span className="font-display font-black text-2xl md:text-3xl text-secondary drop-shadow-[0_0_10px_rgba(0,227,253,0.5)]">${question.value}</span>
                      </>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </>
      )}

      {game && game.active && callout && (
        <div className="relative z-10 flex-1 min-h-0 flex flex-col items-center justify-center gap-8 px-6 animate-[slide-up_0.3s_ease-out]">
          <div className="px-10 py-4 bg-[#301a4d]/60 backdrop-blur-md rounded-xl -rotate-1 border-b-4 border-tertiary">
            <h2 className="font-display font-black text-on-surface text-5xl md:text-6xl tracking-tight uppercase text-center">{activeCategory?.name}</h2>
          </div>
          <div className="font-display font-black text-gold text-8xl md:text-9xl drop-shadow-[0_4px_30px_rgba(234,179,8,0.35)]">${game.active.value}</div>
        </div>
      )}

      {game && game.active && !callout && (
        <div className="relative z-10 flex-1 min-h-0 flex flex-col items-center px-6 pt-4 pb-4 gap-4 overflow-hidden animate-[slide-up_0.3s_ease-out]">
          <div className="shrink-0 text-center">
            <span className="font-display font-extrabold text-tertiary tracking-[0.2em] text-xs uppercase mb-2 block">CATEGORY</span>
            <div className="inline-block px-6 py-2 bg-[#301a4d]/60 backdrop-blur-md rounded-lg -rotate-1 border-b-4 border-tertiary">
              <h2 className="font-display font-bold text-on-surface text-xl tracking-tight uppercase">{activeCategory?.name}</h2>
            </div>
          </div>
          <div className="relative flex-1 min-h-0 w-full max-w-5xl">
            <div className="absolute top-0 left-0 w-16 h-16 border-t-4 border-l-4 border-gold/50 rounded-tl-2xl z-10" />
            <div className="absolute bottom-0 right-0 w-16 h-16 border-b-4 border-r-4 border-gold/50 rounded-br-2xl z-10" />
            <div className="absolute -top-5 -right-5 bg-gold text-navy font-display font-black text-2xl px-6 py-2 rounded-full rotate-6 shadow-xl z-10">${game.active.value}</div>
            <div className="h-full bg-[#291543]/60 backdrop-blur-2xl rounded-2xl p-8 text-center border border-white/5 shadow-[0_40px_100px_rgba(0,0,0,0.6)] flex items-center justify-center overflow-auto">
              <p className="font-display font-extrabold leading-tight text-white text-4xl md:text-5xl drop-shadow-[0_2px_15px_rgba(255,255,255,0.2)]">{game.active.clue}</p>
            </div>
          </div>
          <div className="shrink-0 w-full max-w-xl flex flex-col items-center gap-4">
            {game.phase === "answering" ? (
              <>
                <div className="font-display text-3xl font-bold text-gold animate-[pulse-gold_2s_ease-in-out_infinite] rounded-2xl border border-gold/30 bg-gold/10 px-10 py-6 text-center w-full">
                  ⚡ {playerName(game, game.buzzedPlayerId)}
                </div>
                <TimerBar secondsLeft={secondsLeft} totalSeconds={totalSeconds} label="Time to answer" color="gold" />
              </>
            ) : game.failedPlayerIds.length > 0 ? (
              <>
                <div className="font-display text-2xl font-semibold text-yellow-400">Steal opportunity!</div>
                <TimerBar secondsLeft={secondsLeft} totalSeconds={totalSeconds} label="Steal window" color="yellow" />
              </>
            ) : (
              <>
                <TimerBar secondsLeft={secondsLeft} totalSeconds={totalSeconds} label="Time to buzz" color="cyan" />
                <p className="text-on-surface-variant animate-pulse font-display tracking-wider uppercase text-sm">Waiting for buzz…</p>
              </>
            )}
          </div>
        </div>
      )}

      {game && interlude && (
        <ResultMoment moment={interlude} chooser={playerName(game, game.chooserId)} variant="tv" />
      )}

      {game && game.phase === "ended" && !interlude && (
        <WinnerRevealTV
          finalScores={Object.fromEntries(game.players.map((player) => [player.id, player.score]))}
          players={game.players.map((player) => ({ connId: player.id, playerName: player.name }))}
        >
          <div className="flex flex-wrap justify-center gap-4 mt-6">
            <Button
              variant="gold"
              size="xl"
              onClick={() => navigate(credentials.setId ? `/sets/${encodeURIComponent(credentials.setId)}/host-for-me` : "/quick")}
              className="gap-3 font-display font-black uppercase tracking-wider rounded-2xl px-10"
            >
              <RotateCcw className="w-5 h-5" />
              Play again
            </Button>
            <Button
              variant="outline"
              size="xl"
              onClick={() => navigate("/")}
              className="gap-3 font-display font-black uppercase tracking-wider rounded-2xl px-10"
            >
              <Home className="w-5 h-5" />
              Main menu
            </Button>
          </div>
        </WinnerRevealTV>
      )}
    </div>
  );
}
