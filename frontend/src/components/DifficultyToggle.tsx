import { cn } from "@/lib/utils";

export type Difficulty = "party" | "classic";

const OPTIONS: { value: Difficulty; label: string }[] = [
  { value: "party", label: "Party" },
  { value: "classic", label: "Classic" },
];

/** Party plays easier, for casual groups; Classic follows real Jeopardy difficulty. */
export function DifficultyToggle({
  value,
  onChange,
  disabled,
  className,
}: {
  value: Difficulty;
  onChange: (value: Difficulty) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("flex items-start justify-between gap-6", className)}>
      <div className="min-w-0">
        <p className="text-sm font-semibold text-white">Question difficulty</p>
        <p className="text-xs text-white/35 mt-0.5 leading-snug">
          Party keeps clues approachable for casual groups. Classic follows real Jeopardy difficulty.
        </p>
      </div>
      <div
        role="radiogroup"
        aria-label="Question difficulty"
        className="flex rounded-xl border border-white/10 overflow-hidden shrink-0 text-xs font-display font-bold uppercase tracking-wide"
      >
        {OPTIONS.map((option, index) => (
          <div key={option.value} className="flex">
            {index > 0 && <div className="w-px bg-white/10" />}
            <button
              type="button"
              role="radio"
              aria-checked={value === option.value}
              disabled={disabled}
              onClick={() => onChange(option.value)}
              className={cn(
                "px-3 py-2 transition-colors disabled:opacity-50",
                value === option.value
                  ? "bg-gold/20 text-gold"
                  : "text-white/30 hover:text-white/50 hover:bg-white/5",
              )}
            >
              {option.label}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
