import type { Dispatch, SetStateAction } from "react";
import { cn } from "@/lib/utils";
import type { GameConfig, TimerSetting } from "../types";

type TimerKey = "buzzInTimer" | "questionTimer" | "stealTimer";

const TIMERS: { key: TimerKey; title: string; description: string; max: number; fallback: number }[] = [
  {
    key: "buzzInTimer",
    title: "Buzz-in timer",
    description: "How long the player who buzzes in has to answer before their turn expires",
    max: 120,
    fallback: 20,
  },
  {
    key: "questionTimer",
    title: "Buzz window",
    description: "Total time players have to buzz in after the question is revealed",
    max: 120,
    fallback: 20,
  },
  {
    key: "stealTimer",
    title: "Steal window",
    description: "Time remaining players get to buzz in after someone answers wrong",
    max: 60,
    fallback: 10,
  },
];

function Toggle({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className={cn(
        "w-11 h-6 rounded-full transition-all duration-200 relative shrink-0",
        on ? "bg-gold" : "bg-white/15",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all duration-200",
          on ? "left-[calc(100%-1.375rem)]" : "left-0.5",
        )}
      />
    </button>
  );
}

export function GameSettingsCard({
  config,
  onChange,
  allowDisableTimers = true,
  className,
}: {
  config: GameConfig;
  onChange: Dispatch<SetStateAction<GameConfig>>;
  /** Hostless quick games need every timer, so they hide the on/off toggles. */
  allowDisableTimers?: boolean;
  className?: string;
}) {
  const updateTimer = (key: TimerKey, update: Partial<TimerSetting>) =>
    onChange((c) => ({ ...c, [key]: { ...c[key], ...update } }));

  return (
    <div className={cn("rounded-2xl border border-white/10 bg-surface p-6", className)}>
      <div className="mb-5">
        <h3 className="font-display font-bold text-white text-base">
          Customize your game
        </h3>
        <p className="text-white/30 text-xs mt-1">
          These settings lock in when you hit Start — you can't change them
          mid-game
        </p>
      </div>

      <div className="space-y-0 divide-y divide-white/5">
        {TIMERS.map(({ key, title, description, max, fallback }) => {
          const timer = config[key];
          const enabled = timer.enabled || !allowDisableTimers;
          return (
            <div
              key={key}
              className="flex items-center justify-between gap-4 py-4 first:pt-0"
            >
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white">{title}</p>
                <p className="text-xs text-white/35 mt-0.5 leading-snug">
                  {description}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {enabled && (
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      aria-label={`${title} seconds`}
                      min={5}
                      max={max}
                      value={timer.seconds}
                      onChange={(e) =>
                        updateTimer(key, {
                          seconds: Number(e.target.value) || fallback,
                        })
                      }
                      className="w-14 h-8 rounded-lg bg-navy-3 border border-white/10 text-center text-sm text-white"
                    />
                    <span className="text-xs text-white/30">sec</span>
                  </div>
                )}
                {allowDisableTimers && (
                  <Toggle
                    on={timer.enabled}
                    onToggle={() => updateTimer(key, { enabled: !timer.enabled })}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-1 pt-5 border-t border-white/8">
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-white">
              Wrong answer penalty
            </p>
            <p className="text-xs text-white/35 mt-0.5 leading-snug">
              What happens to a player's score when they buzz in and answer
              incorrectly
            </p>
          </div>
          <div className="flex rounded-xl border border-white/10 overflow-hidden shrink-0 text-xs font-display font-bold uppercase tracking-wide">
            <button
              type="button"
              onClick={() => onChange((c) => ({ ...c, wrongAnswerPenalty: "subtract" }))}
              className={cn(
                "px-3 py-2 transition-colors",
                config.wrongAnswerPenalty === "subtract"
                  ? "bg-red-500/25 text-red-300"
                  : "text-white/30 hover:text-white/50 hover:bg-white/5",
              )}
            >
              −Points
            </button>
            <div className="w-px bg-white/10" />
            <button
              type="button"
              onClick={() => onChange((c) => ({ ...c, wrongAnswerPenalty: "nothing" }))}
              className={cn(
                "px-3 py-2 transition-colors",
                config.wrongAnswerPenalty === "nothing"
                  ? "bg-secondary/15 text-secondary"
                  : "text-white/30 hover:text-white/50 hover:bg-white/5",
              )}
            >
              No penalty
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
