import { Check, Hourglass, X } from "lucide-react";
import type { QuickInterlude } from "@/hooks/useQuickGame";
import { cn } from "@/lib/utils";

const TONES = {
  correct: { icon: Check, ring: "border-gold/60 bg-gold/15 text-gold", text: "text-gold", glow: "bg-gold/20" },
  incorrect: { icon: X, ring: "border-red-400/60 bg-red-500/15 text-red-400", text: "text-red-400", glow: "bg-red-500/15" },
  unanswered: { icon: Hourglass, ring: "border-secondary/60 bg-secondary/15 text-secondary", text: "text-secondary", glow: "bg-secondary/15" },
};

function money(delta: number): string {
  return `${delta < 0 ? "-" : "+"}$${Math.abs(delta).toLocaleString()}`;
}

function headline(moment: QuickInterlude, mine: boolean): string {
  if (moment.outcome === "unanswered") return "Time's up!";
  if (mine) return moment.outcome === "correct" ? "You got it!" : "Not quite!";
  const name = moment.playerName ?? "A player";
  return moment.outcome === "correct" ? `${name} got it!` : `${name} missed it`;
}

function nextLine(moment: QuickInterlude, chooser: string | null, mine: boolean): string {
  if (moment.next === "steal") return mine ? "Others can steal it now…" : "Steal opportunity coming up…";
  if (moment.next === "end") return "Final scores coming up…";
  return chooser ? `${chooser} picks next` : "Back to the board";
}

/** Full-screen beat between a clue's result and whatever comes next. */
export function ResultMoment({ moment, chooser, myId, variant }: {
  moment: QuickInterlude;
  chooser: string | null;
  myId?: string | null;
  variant: "tv" | "phone";
}) {
  const tone = TONES[moment.outcome];
  const Icon = tone.icon;
  const mine = !!myId && moment.playerId === myId;
  const tv = variant === "tv";
  const duration = Math.min(5000, Math.max(0, moment.until - Date.now()));

  return (
    <div
      role="status"
      aria-live="assertive"
      className="fixed inset-0 z-40 flex items-center justify-center bg-navy/90 backdrop-blur-md px-6 animate-fade-in"
    >
      <div className={cn("absolute w-[60vmin] h-[60vmin] rounded-full blur-[120px] pointer-events-none", tone.glow)} />
      <div
        key={moment.until}
        className={cn("relative flex flex-col items-center text-center", tv ? "gap-6 max-w-5xl" : "gap-4 max-w-md")}
      >
        <div
          className={cn(
            "rounded-full border-4 flex items-center justify-center animate-[moment-pop_0.5s_ease-out]",
            tone.ring, tv ? "w-32 h-32" : "w-20 h-20",
          )}
        >
          <Icon className={tv ? "w-16 h-16" : "w-10 h-10"} strokeWidth={3} />
        </div>
        <h2
          className={cn(
            "font-display font-black uppercase tracking-tight leading-none animate-slide-up",
            tone.text, tv ? "text-7xl" : "text-4xl",
          )}
        >
          {headline(moment, mine)}
        </h2>
        {moment.scoreDelta !== undefined && moment.scoreDelta !== 0 && (
          <p className={cn("font-display font-black animate-slide-up", tone.text, tv ? "text-5xl" : "text-3xl")}>
            {money(moment.scoreDelta)}
          </p>
        )}
        {moment.answer && (
          <div className="mt-2 flex flex-col items-center gap-2 animate-[slide-up_0.5s_ease-out]">
            <span className="font-display font-bold uppercase tracking-[0.3em] text-on-surface-variant text-xs">
              The answer
            </span>
            <div className="relative">
              <div className="absolute -inset-1 bg-linear-to-r from-secondary via-gold to-tertiary rounded-2xl blur opacity-30" />
              <p
                className={cn(
                  "relative bg-[#22103a] border border-outline-variant/20 rounded-2xl font-display font-black text-white -rotate-1",
                  tv ? "px-10 py-5 text-5xl" : "px-6 py-3 text-2xl",
                )}
              >
                {moment.answer}
              </p>
            </div>
          </div>
        )}
        <p className={cn("font-display font-bold uppercase tracking-widest text-on-surface-variant", tv ? "text-lg mt-4" : "text-sm mt-2")}>
          {nextLine(moment, chooser, mine)}
        </p>
        <div className={cn("h-1 rounded-full bg-white/10 overflow-hidden", tv ? "w-96" : "w-48")}>
          <div
            className={cn("h-full origin-left", moment.outcome === "correct" ? "bg-gold" : moment.outcome === "incorrect" ? "bg-red-400" : "bg-secondary")}
            style={{ animation: `moment-progress ${duration}ms linear forwards` }}
          />
        </div>
      </div>
    </div>
  );
}
