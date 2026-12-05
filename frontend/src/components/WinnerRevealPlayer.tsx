import { useEffect, useState } from "react";
import { Trophy } from "lucide-react";
import { cn } from "@/lib/utils";
import { joinNames, rankStandings } from "@/lib/standings";

export function WinnerRevealPlayer({
  finalScores,
  players,
  myName,
}: {
  finalScores: Record<string, number>;
  players: { connId: string; playerName: string }[];
  myName: string;
}) {
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setRevealed(true), 3000);
    return () => clearTimeout(timer);
  }, []);

  const { standings, winners } = rankStandings(finalScores, players);
  const tie = winners.length > 1;
  const iWon = winners.some((winner) => winner.name === myName);
  const title = iWon ? (tie ? "You tied for first!" : "YOU WIN!") : joinNames(winners.map((winner) => winner.name));

  if (!revealed) {
    return (
      <div className="flex flex-col items-center py-16 gap-6 text-center">
        <p className="font-display font-bold uppercase tracking-widest text-on-surface-variant text-sm">
          All questions answered!
        </p>
        <p className="font-display text-4xl font-black italic text-gold animate-[drumroll_0.6s_ease-in-out_infinite] drop-shadow-glow">
          And the winner is…
        </p>
        <div className="flex gap-2 mt-4">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="w-3 h-3 rounded-full bg-gold animate-[countdown-pulse_0.8s_ease-in-out_infinite]"
              style={{ animationDelay: `${i * 0.2}s` }}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center py-12 animate-[winner-reveal_0.6s_ease-out] text-center">
      <div className="relative mb-4">
        <div className="absolute inset-0 rounded-full bg-gold/20 blur-2xl scale-150" />
        <Trophy className="relative w-16 h-16 text-gold animate-[trophy-glow_2s_ease-in-out_infinite]" />
      </div>
      {tie && !iWon && (
        <p className="font-display font-bold uppercase tracking-[0.3em] text-secondary text-xs mb-2">It's a tie!</p>
      )}
      <h2 className="font-display text-4xl font-black italic uppercase tracking-tight text-gold mb-1 animate-[glow-text-gold_3s_ease-in-out_infinite]">
        {title}
      </h2>
      <p className="font-display font-bold text-on-surface-variant mb-10">
        ${winners[0]?.score ?? 0}
      </p>
      <div className="flex gap-3 flex-wrap justify-center mb-10">
        {standings.map((standing) => (
          <div
            key={standing.id}
            className={cn(
              "flex flex-col items-center p-5 rounded-2xl border min-w-[110px] backdrop-blur-md",
              standing.name === myName ? "ring-2 ring-gold/30" : "",
              standing.winner
                ? "border-gold/40 bg-[#291543] shadow-[0_0_30px_rgba(255,254,172,0.15)]"
                : "border-outline-variant/20 bg-[#22103a]",
            )}
          >
            <span className="text-3xl mb-1">{standing.winner ? "🏆" : `#${standing.rank}`}</span>
            <span className="font-display font-bold text-on-surface">{standing.name}</span>
            <span
              className={cn(
                "font-display text-2xl font-black mt-1",
                standing.winner ? "text-gold drop-shadow-glow" : "text-on-surface-variant",
              )}
            >
              ${standing.score}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
