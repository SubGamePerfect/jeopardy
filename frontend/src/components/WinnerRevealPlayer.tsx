import { useEffect, useState } from "react";
import { Trophy } from "lucide-react";
import { cn } from "@/lib/utils";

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

  const sorted = Object.entries(finalScores).sort(([, a], [, b]) => b - a);
  const winnerConnId = sorted[0]?.[0];
  const winnerPlayer = players.find((p) => p.connId === winnerConnId);
  const winnerName = winnerPlayer?.playerName ?? winnerConnId;
  const winnerScore = sorted[0]?.[1] ?? 0;
  const isMe = winnerPlayer?.playerName === myName;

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
        <div className="absolute inset-0 rounded-full bg-gold/20 blur-2xl animate-[pulse-gold_2s_ease-in-out_infinite] scale-150" />
        <Trophy className="relative w-16 h-16 text-gold [filter:drop-shadow(0_0_16px_rgba(255,254,172,0.8))] animate-[pulse-gold_2s_ease-in-out_infinite]" />
      </div>
      <h2 className="font-display text-4xl font-black italic uppercase tracking-tight text-gold mb-1 animate-[glow-text-gold_3s_ease-in-out_infinite]">
        {isMe ? "YOU WIN!" : winnerName}
      </h2>
      <p className="font-display font-bold text-on-surface-variant mb-10">
        ${winnerScore}
      </p>
      <div className="flex gap-3 flex-wrap justify-center mb-10">
        {sorted.map(([connId, score], i) => {
          const p = players.find((pl) => pl.connId === connId);
          return (
            <div
              key={connId}
              className={cn(
                "flex flex-col items-center p-5 rounded-2xl border min-w-[110px] backdrop-blur-md",
                p?.playerName === myName ? "ring-2 ring-gold/30" : "",
                i === 0
                  ? "border-gold/40 bg-[#291543] shadow-[0_0_30px_rgba(255,254,172,0.15)]"
                  : "border-outline-variant/20 bg-[#22103a]",
              )}
            >
              <span className="text-3xl mb-1">
                {i === 0 ? "🏆" : `#${i + 1}`}
              </span>
              <span className="font-display font-bold text-on-surface">
                {p?.playerName ?? connId}
              </span>
              <span
                className={cn(
                  "font-display text-2xl font-black mt-1",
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
  );
}
