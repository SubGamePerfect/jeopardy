import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Trophy } from "lucide-react";
import { cn } from "@/lib/utils";
import { joinNames, rankStandings } from "@/lib/standings";

export const VALUES = [100, 200, 300, 400, 500];

export function TimerBar({
  secondsLeft,
  totalSeconds,
  label,
  color = "gold",
}: {
  secondsLeft: number | null;
  totalSeconds: number | null;
  label: string;
  color?: "gold" | "cyan" | "yellow";
}) {
  if (secondsLeft === null) return null;
  const pct = totalSeconds
    ? Math.max(0, (secondsLeft / totalSeconds) * 100)
    : 100;
  const isLow = secondsLeft <= 5;

  const colorMap = {
    gold: {
      text: isLow ? "text-red-400" : "text-gold drop-shadow-glow",
      bar: "from-gold to-gold/70",
      track: "bg-gold/10",
      glow: "shadow-[0_0_16px_rgba(255,254,172,0.3)]",
    },
    cyan: {
      text: isLow ? "text-red-400" : "text-secondary",
      bar: "from-secondary to-secondary/70",
      track: "bg-secondary/10",
      glow: "shadow-[0_0_16px_rgba(0,227,253,0.3)]",
    },
    yellow: {
      text: isLow ? "text-red-400" : "text-yellow-400",
      bar: "from-yellow-400 to-yellow-400/70",
      track: "bg-yellow-400/10",
      glow: "shadow-[0_0_16px_rgba(250,204,21,0.3)]",
    },
  }[color];

  return (
    <div className="flex flex-col items-center gap-2 w-full max-w-sm">
      <span className="text-on-surface-variant uppercase tracking-widest text-xs font-bold font-display">
        {label}
      </span>
      <span
        className={cn(
          "font-display font-black text-7xl min-w-[2ch] text-center leading-none",
          colorMap.text,
          isLow && "animate-[countdown-pulse_0.8s_ease-in-out_infinite]",
        )}
      >
        {secondsLeft}
      </span>
      <div
        className={cn(
          "w-full h-3 rounded-full p-0.5 relative overflow-hidden",
          colorMap.track,
          colorMap.glow,
        )}
      >
        <div
          className={cn(
            "h-full bg-linear-to-r rounded-full transition-[width] duration-300",
            colorMap.bar,
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export function WinnerRevealTV({
  finalScores,
  players,
  children,
}: {
  finalScores: Record<string, number>;
  players: { connId: string; playerName: string }[];
  /** Controls shown under the standings, such as play again. */
  children?: ReactNode;
}) {
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setRevealed(true), 3000);
    return () => clearTimeout(timer);
  }, []);

  const { standings, winners } = rankStandings(finalScores, players);
  const tie = winners.length > 1;

  if (!revealed) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen gap-8">
        <p className="font-display text-4xl text-on-surface-variant">
          All questions answered!
        </p>
        <p className="font-display text-6xl font-black italic text-gold animate-[drumroll_0.6s_ease-in-out_infinite] drop-shadow-[0_0_30px_rgba(255,254,172,0.5)]">
          And the winner is…
        </p>
        <div className="flex gap-3 mt-4">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="w-4 h-4 rounded-full bg-gold animate-[countdown-pulse_0.8s_ease-in-out_infinite]"
              style={{ animationDelay: `${i * 0.2}s` }}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center justify-center min-h-screen gap-6 animate-[winner-reveal_0.6s_ease-out] px-6">
      <Trophy className="w-24 h-24 text-gold animate-[trophy-glow_2s_ease-in-out_infinite]" />
      {tie && (
        <p className="font-display font-bold uppercase tracking-[0.3em] text-secondary text-xl">It's a tie!</p>
      )}
      <h1 className="font-display text-7xl font-black italic uppercase tracking-tight text-gold text-center animate-[glow-text-gold_3s_ease-in-out_infinite] drop-shadow-[0_0_40px_rgba(255,254,172,0.5)]">
        {joinNames(winners.map((winner) => winner.name))}
      </h1>
      <p className="font-display text-4xl font-bold text-on-surface-variant">
        ${winners[0]?.score ?? 0}
      </p>
      <div className="flex gap-4 flex-wrap justify-center mt-8">
        {standings.map((standing) => (
          <div
            key={standing.id}
            className={cn(
              "flex flex-col items-center p-6 rounded-2xl border min-w-[140px] backdrop-blur-md",
              standing.winner
                ? "border-gold/40 bg-[#291543] shadow-[0_0_40px_rgba(255,254,172,0.15)]"
                : "border-outline-variant/20 bg-[#22103a]",
            )}
          >
            <span className="text-4xl mb-2">{standing.winner ? "🏆" : `#${standing.rank}`}</span>
            <span className="font-display font-bold text-lg text-on-surface">{standing.name}</span>
            <span
              className={cn(
                "font-display text-3xl font-black mt-1",
                standing.winner ? "text-gold drop-shadow-glow" : "text-on-surface-variant",
              )}
            >
              ${standing.score}
            </span>
          </div>
        ))}
      </div>
      {children}
    </div>
  );
}
