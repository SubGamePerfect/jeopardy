import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Monitor, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GameSettingsCard } from "@/components/GameSettingsCard";
import { createQuickRoom, quickSettingsFromConfig } from "@/lib/quickGame";
import { DEFAULT_GAME_CONFIG } from "../types";
import type { GameConfig } from "../types";

export default function QuickSetup() {
  const navigate = useNavigate();
  const [config, setConfig] = useState<GameConfig>(DEFAULT_GAME_CONFIG);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const { roomCode } = await createQuickRoom(quickSettingsFromConfig(config));
      navigate(`/tv?room=${roomCode}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create the game.");
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl mx-auto px-4 py-6 flex flex-col gap-5">
      <div className="flex items-center gap-4 rounded-2xl border border-secondary/25 bg-secondary/5 px-5 py-4">
        <Sparkles className="w-5 h-5 text-secondary shrink-0" />
        <div>
          <p className="font-display font-bold text-secondary text-sm uppercase tracking-widest leading-none">
            Quick game
          </p>
          <p className="text-white/40 text-xs mt-1">
            We'll generate a fresh board of 5 categories from the question
            bank. Pick your settings, then put the next screen on the TV —
            players join from there with the room code.
          </p>
        </div>
      </div>

      <GameSettingsCard config={config} onChange={setConfig} allowDisableTimers={false} />

      {error && (
        <div role="alert" className="rounded-xl border border-red-500/30 bg-red-900/20 text-red-300 px-4 py-3 text-sm">
          {error}
        </div>
      )}

      <Button
        variant="gold"
        size="xl"
        onClick={confirm}
        disabled={busy}
        className="w-full gap-3 font-display font-black uppercase tracking-wider rounded-2xl"
      >
        <Monitor className="w-5 h-5" />
        {busy ? "Creating room…" : "Continue to TV screen"}
      </Button>
    </div>
  );
}
