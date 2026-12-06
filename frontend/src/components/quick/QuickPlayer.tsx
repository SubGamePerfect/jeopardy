import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Clock, Loader2, LogOut, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WinnerRevealPlayer } from "@/components/WinnerRevealPlayer";
import { ResultMoment } from "@/components/quick/ResultMoment";
import { useCountdown } from "@/hooks/useCountdown";
import { useQuickGame } from "@/hooks/useQuickGame";
import type { QuickCredentials, QuickState } from "@/hooks/useQuickGame";
import { cn } from "@/lib/utils";

function nameOf(game: QuickState, id: string | null): string | undefined {
  return game.players.find((player) => player.id === id)?.name;
}

function Countdown({ secondsLeft }: { secondsLeft: number | null }) {
  if (secondsLeft === null) return null;
  return (
    <div className="flex items-center gap-2">
      <Clock className="w-4 h-4 text-on-surface-variant" />
      <span
        className={cn(
          "font-display font-black text-xl",
          secondsLeft <= 5 ? "text-red-400 animate-[countdown-pulse_0.8s_ease-in-out_infinite]" : "text-gold drop-shadow-glow",
        )}
      >
        {secondsLeft}s
      </span>
    </div>
  );
}

function AnswerForm({ disabled, onSubmit }: { disabled: boolean; onSubmit: (answer: string) => void }) {
  const [answer, setAnswer] = useState("");
  return (
    <form
      className="w-full flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!answer.trim()) return;
        onSubmit(answer.trim());
        setAnswer("");
      }}
    >
      <Input
        aria-label="Your answer"
        value={answer}
        maxLength={500}
        autoFocus
        onChange={(event) => setAnswer(event.target.value)}
        placeholder="Type your answer"
        className="h-14 text-lg bg-navy-3 border-gold/40 placeholder:text-outline/40"
      />
      <Button type="submit" variant="gold" size="xl" disabled={disabled || !answer.trim()} className="w-full rounded-full font-display font-black uppercase tracking-wider">
        Submit answer
      </Button>
    </form>
  );
}

export function QuickPlayer({ credentials }: { credentials: QuickCredentials }) {
  const { lobby, game, playerId, deadline, interlude, notice, error, connected, send, callout } = useQuickGame(credentials);
  const { secondsLeft } = useCountdown(deadline);
  const navigate = useNavigate();
  const me = game?.players.find((player) => player.id === playerId);

  return (
    <div className="max-w-2xl mx-auto px-4 py-6 flex flex-col min-h-[calc(100dvh-3.5rem)]">
      {!connected && (
        <div className="rounded-xl border border-yellow-500/30 bg-yellow-900/20 text-yellow-300 px-4 py-3 mb-4 text-sm flex items-center gap-2">
          <WifiOff className="w-4 h-4 shrink-0" />
          <span>Connecting…</span>
          <Loader2 className="w-4 h-4 animate-spin ml-auto shrink-0" />
        </div>
      )}
      {(error || notice) && (
        <div
          role={error ? "alert" : "status"}
          className={cn(
            "rounded-xl border px-4 py-3 mb-4 text-sm",
            error ? "border-red-500/30 bg-red-900/20 text-red-300" : "border-secondary/30 bg-secondary/10 text-secondary",
          )}
        >
          {error ?? notice}
        </div>
      )}

      {game && game.phase !== "ended" && (
        <div className="flex flex-wrap justify-center gap-2 mb-4">
          {game.players.map((player) => (
            <span
              key={player.id}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-display font-bold uppercase",
                player.id === playerId ? "bg-gold text-navy" : "bg-surface-bright text-on-surface",
                !player.connected && "opacity-50",
              )}
            >
              {player.name} · {player.score < 0 ? `-$${Math.abs(player.score)}` : `$${player.score}`}
            </span>
          ))}
        </div>
      )}

      {!game && (
        <div className="flex flex-col items-center gap-8 py-8">
          <div className="relative bg-navy-3 border border-outline-variant/20 px-8 py-6 rounded-2xl flex flex-col items-center neon-border-glow w-full">
            <span className="text-outline text-xs font-display font-bold uppercase tracking-widest mb-2">Room Code</span>
            <span className="font-display text-6xl font-black text-gold tracking-[0.2em] drop-shadow-glow">{credentials.roomCode}</span>
          </div>
          <div className="flex flex-wrap justify-center gap-2">
            {lobby?.players.map((player) => (
              <span key={player.id} className="rounded-full bg-surface-bright text-on-surface px-3 py-1 text-xs font-display font-bold uppercase">
                {player.name}
              </span>
            ))}
          </div>
          <div className="flex items-center gap-3">
            <Loader2 className="w-4 h-4 text-secondary/60 animate-spin" />
            <p className="font-display text-sm font-bold uppercase tracking-wider text-outline">Waiting for the game to start…</p>
          </div>
        </div>
      )}

      {game?.phase === "choosing" && (
        game.chooserId === playerId ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <p className="font-display font-bold uppercase tracking-widest text-gold text-sm">Your pick!</p>
              <Countdown secondsLeft={secondsLeft} />
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {game.board.map((category) => (
                <div key={category.slug} className="flex flex-col gap-1.5">
                  <div className="h-16 flex items-center justify-center text-center px-1 bg-[#301a4d] rounded-xl">
                    <span className="font-display font-extrabold text-[10px] text-gold uppercase leading-tight break-words">{category.name}</span>
                  </div>
                  {category.questions.map((question) => (
                    <button
                      key={question.value}
                      disabled={!connected || question.used}
                      onClick={() => send({ action: "QUICK_SELECT", categorySlug: category.slug, value: question.value })}
                      className="h-12 rounded-xl bg-[#291543] border border-secondary/20 font-display font-black text-secondary disabled:opacity-25 active:scale-95 transition-transform"
                    >
                      {question.used ? "" : `$${question.value}`}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center py-16 gap-6 text-center">
            <div className="w-20 h-20 rounded-full border-2 border-outline-variant/30 bg-surface-bright/30 flex items-center justify-center">
              <span className="text-4xl">👀</span>
            </div>
            <p className="font-display font-bold uppercase tracking-widest text-on-surface-variant text-sm">
              {nameOf(game, game.chooserId) ?? "A player"} is picking a question…
            </p>
          </div>
        )
      )}

      {game?.active && (
        <div className="flex flex-col flex-1 items-center animate-[slide-up_0.3s_ease-out] gap-4">
          <div className="relative w-full">
            <div className="absolute -top-3 -right-3 bg-gold text-navy font-display font-black text-sm px-3 py-1 rounded-full rotate-6 z-10">${game.active.value}</div>
            <div className="rounded-2xl border border-white/5 bg-[#291543]/60 px-6 py-8 text-center backdrop-blur">
              {callout ? (
                <p className="font-display font-black text-2xl text-on-surface uppercase tracking-tight">
                  {game.board.find((category) => category.slug === game.active?.categorySlug)?.name}
                </p>
              ) : (
                <p className="font-display font-bold text-xl text-on-surface leading-relaxed">{game.active.clue}</p>
              )}
            </div>
          </div>
          {!callout && <Countdown secondsLeft={secondsLeft} />}
          {callout ? (
            <div className="relative w-64 h-64 flex items-center justify-center select-none opacity-50">
              <div className="absolute inset-3 rounded-full bg-[#291543] border-4 border-white/10 flex items-center justify-center">
                <span className="text-on-surface-variant font-display font-black text-2xl uppercase tracking-widest animate-pulse">Get ready…</span>
              </div>
            </div>
          ) : game.phase === "answering" ? (
            game.buzzedPlayerId === playerId ? (
              <AnswerForm disabled={!connected} onSubmit={(answer) => send({ action: "QUICK_ANSWER", answer })} />
            ) : (
              <div className="w-full rounded-2xl border border-outline-variant/20 bg-[#291543] p-5 text-center font-display text-xl font-bold uppercase tracking-wide text-on-surface">
                {nameOf(game, game.buzzedPlayerId)} buzzed in!
              </div>
            )
          ) : playerId && game.failedPlayerIds.includes(playerId) ? (
            <div className="w-full rounded-2xl border border-outline-variant/20 bg-[#22103a] p-5 text-center">
              <p className="font-display text-lg font-bold uppercase tracking-wide text-on-surface-variant">You already answered wrong</p>
              <p className="text-outline text-sm mt-1">Can&apos;t buzz again on this question</p>
            </div>
          ) : game.failedPlayerIds.length > 0 ? (
            <button
              disabled={!connected}
              onClick={() => send({ action: "QUICK_BUZZ" })}
              className="w-full rounded-full bg-yellow-500 hover:bg-yellow-400 active:scale-95 text-navy font-display text-2xl font-black uppercase tracking-widest py-5 shadow-[0_0_30px_rgba(234,179,8,0.4)] transition-all duration-150"
            >
              STEAL!
            </button>
          ) : (
            <button
              disabled={!connected}
              onClick={() => send({ action: "QUICK_BUZZ" })}
              className="relative group w-64 h-64 flex items-center justify-center select-none active:scale-95 transition-transform duration-75"
            >
              <div className="absolute inset-0 bg-gold/20 rounded-full blur-3xl group-active:bg-gold/40 transition-colors" />
              <div className="absolute inset-3 rounded-full bg-linear-to-br from-gold via-[#f3f300] to-[#e4e400] border-4 border-white/20 flex flex-col items-center justify-center overflow-hidden shadow-[0_0_60px_rgba(255,254,172,0.6)]">
                <span className="relative z-10 text-navy font-display font-black text-5xl italic tracking-tighter uppercase">BUZZ</span>
                <span className="relative z-10 text-navy/40 font-display font-bold text-[10px] uppercase tracking-[0.3em] mt-1">Tap to Answer</span>
              </div>
            </button>
          )}
        </div>
      )}

      {game && interlude && (
        <ResultMoment moment={interlude} chooser={nameOf(game, game.chooserId) ?? null} myId={playerId} variant="phone" />
      )}

      {game?.phase === "ended" && !interlude && (
        <>
          <WinnerRevealPlayer
            finalScores={Object.fromEntries(game.players.map((player) => [player.id, player.score]))}
            players={game.players.map((player) => ({ connId: player.id, playerName: player.name }))}
            myName={me?.name ?? ""}
          />
          <p className="text-center text-on-surface-variant text-sm mb-4">Thanks for playing! The host can start another game from the TV.</p>
          <Button variant="outline" size="lg" onClick={() => navigate("/")} className="self-center gap-2 rounded-full font-display font-black uppercase tracking-wider">
            <LogOut className="w-4 h-4" />
            Leave game
          </Button>
        </>
      )}
    </div>
  );
}
