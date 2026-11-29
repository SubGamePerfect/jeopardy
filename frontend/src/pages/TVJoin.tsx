import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type AutoJoinState = { autoJoinName: string };

export default function TVJoin() {
  const navigate = useNavigate();
  const [roomCode, setRoomCode] = useState("");
  const [playerName, setPlayerName] = useState("");

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const code = roomCode.trim().toUpperCase();
    const name = playerName.trim();
    if (!code || !name) return;
    const state: AutoJoinState = { autoJoinName: name };
    navigate(`/play?room=${encodeURIComponent(code)}`, { state });
  }

  return (
    <div className="relative h-full overflow-y-auto bg-navy">
      <div className="fixed inset-0 pointer-events-none z-0 overflow-hidden">
        <div className="absolute -top-24 -left-24 w-[500px] h-[500px] bg-secondary/5 rounded-full blur-[120px]" />
        <div className="absolute top-1/3 -right-32 w-[400px] h-[400px] bg-tertiary/5 rounded-full blur-[100px]" />
        <div className="absolute bottom-0 left-1/3 w-[400px] h-[400px] bg-gold/5 rounded-full blur-[120px]" />
      </div>

      <div className="relative z-10 min-h-full flex flex-col items-center justify-center gap-8 md:gap-10 px-5 py-10">
        <div className="text-center">
          <p className="font-display text-secondary text-xs md:text-sm font-bold uppercase tracking-[0.3em] mb-2">
            Join the show
          </p>
          <h1 className="font-display font-black italic text-5xl md:text-7xl uppercase tracking-tight text-gold drop-shadow-[0_0_40px_rgba(255,254,172,0.5)] animate-[glow-text-gold_3s_ease-in-out_infinite]">
            JEOPARDY!
          </h1>
        </div>

        <form onSubmit={submit} className="w-full max-w-xl flex flex-col gap-4">
          <div className="relative">
            <div className="absolute -inset-1 bg-linear-to-r from-secondary via-gold to-tertiary rounded-2xl blur opacity-30" />
            <label className="relative bg-[#22103a] border border-outline-variant/20 px-6 md:px-10 py-5 md:py-6 rounded-2xl flex flex-col items-center neon-border-glow">
              <span className="text-outline text-xs font-display font-bold uppercase tracking-widest mb-2">
                Room Code
              </span>
              <input
                value={roomCode}
                onChange={(e) => setRoomCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
                placeholder="ABCD"
                maxLength={6}
                autoFocus
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                aria-label="Room code"
                style={{ fontSize: "clamp(3.5rem, 10vw, 6rem)", fontWeight: 900, lineHeight: 1.1 }}
                className="w-full min-w-0 py-1 pl-[0.25em] text-center font-display font-black tracking-[0.25em] uppercase text-gold drop-shadow-glow bg-transparent border-none outline-none placeholder:text-outline/20"
              />
            </label>
          </div>
          <Input
            value={playerName}
            onChange={(e) => setPlayerName(e.target.value)}
            placeholder="Your name"
            maxLength={24}
            aria-label="Your name"
            className="h-14 md:h-16 text-lg md:text-xl text-center bg-navy-3 border-outline-variant/30 focus:border-secondary/50 focus:ring-secondary/20 placeholder:text-outline/40"
          />
          <Button
            type="submit"
            variant="gold"
            size="xl"
            disabled={!roomCode.trim() || !playerName.trim()}
            className="w-full font-display font-black uppercase tracking-wider rounded-full"
          >
            Join Game <ChevronRight className="w-5 h-5" />
          </Button>
        </form>

        <p className="text-center text-outline/50 text-xs tracking-widest uppercase">
          Enter the code shown on the TV · No account needed
        </p>
      </div>
    </div>
  );
}
