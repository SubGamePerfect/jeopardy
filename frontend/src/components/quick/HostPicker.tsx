import { useEffect, useRef, useState } from "react";
import { Mic, MicOff, Pause, Play } from "lucide-react";
import { HOST_OPTIONS, NO_HOST } from "@/lib/hosts";
import { cn } from "@/lib/utils";

/** Host cards for quick games: a voiced host with a preview clip, or no voice. */
export function HostPicker({ value, onChange, disabled }: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);

  useEffect(() => () => audio.current?.pause(), []);

  function preview(id: string, url: string) {
    audio.current?.pause();
    if (playing === id) { setPlaying(null); return; }
    const clip = new Audio(url);
    audio.current = clip;
    clip.onended = () => setPlaying(current => (current === id ? null : current));
    clip.play().then(() => setPlaying(id)).catch(() => {
      setPlaying(null);
      setUnavailable(id);
    });
  }

  const options = [
    ...HOST_OPTIONS.map(option => ({ ...option, icon: Mic })),
    { id: NO_HOST, name: "No voice", blurb: "Silent board. Players read clues on the TV.", preview: undefined, icon: MicOff },
  ];

  return (
    <div>
      <p className="text-sm font-semibold text-white">Host</p>
      <p className="text-xs text-white/35 mt-0.5 leading-snug">
        Who runs the show. The host speaks through the TV: intros, clues, and reactions to every answer.
      </p>
      <div role="radiogroup" aria-label="Host" className="grid gap-3 mt-4 sm:grid-cols-2">
        {options.map(option => {
          const selected = value === option.id;
          const Icon = option.icon;
          return (
            <div
              key={option.id}
              className={cn(
                "relative rounded-xl border p-4 transition-colors",
                selected ? "border-gold/50 bg-gold/10" : "border-white/10 hover:border-white/25 hover:bg-white/5",
                disabled && "opacity-50",
              )}
            >
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => onChange(option.id)}
                className="text-left w-full pr-10 after:absolute after:inset-0 after:content-['']"
              >
                <span className={cn("flex items-center gap-2 font-display font-bold uppercase tracking-wide text-sm", selected ? "text-gold" : "text-white")}>
                  <Icon className="w-4 h-4" />
                  {option.name}
                </span>
                <span className="block text-xs text-white/45 mt-1 leading-snug">
                  {unavailable === option.id ? "Preview unavailable right now." : option.blurb}
                </span>
              </button>
              {option.preview && (
                <button
                  type="button"
                  aria-label={playing === option.id ? `Stop ${option.name} preview` : `Play ${option.name} preview`}
                  onClick={() => preview(option.id, option.preview!)}
                  className="absolute z-10 top-3 right-3 w-8 h-8 rounded-full border border-white/15 bg-white/5 flex items-center justify-center text-secondary hover:bg-white/10"
                >
                  {playing === option.id ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
