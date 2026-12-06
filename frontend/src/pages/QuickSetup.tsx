import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Monitor, Sparkles, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GameSettingsCard } from "@/components/GameSettingsCard";
import { DifficultyToggle, type Difficulty } from "@/components/DifficultyToggle";
import { HostPicker } from "@/components/quick/HostPicker";
import { createQuickRoom, quickSettingsFromConfig } from "@/lib/quickGame";
import { savedHostChoice, saveHostChoice } from "@/lib/hosts";
import { HOST_VOICE_ENABLED } from "../amplify-config";
import { DEFAULT_GAME_CONFIG } from "../types";
import type { GameConfig } from "../types";
import { apiFetch } from "../api";

export default function QuickSetup() {
  const navigate = useNavigate();
  const { setId } = useParams();
  const [savedSet, setSavedSet] = useState<{ setId: string; title: string } | null>(null);
  const [loading, setLoading] = useState(!!setId);
  const [config, setConfig] = useState<GameConfig>(DEFAULT_GAME_CONFIG);
  const [difficulty, setDifficulty] = useState<Difficulty>("party");
  const [host, setHost] = useState(savedHostChoice);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSavedSet(null);
    setError(null);
    setLoading(!!setId);
    if (setId) {
      apiFetch<{ setId: string; title: string }>(`/sets/${encodeURIComponent(setId)}`)
        .then(set => { if (!cancelled) setSavedSet({ setId: set.setId, title: set.title }); })
        .catch(caught => {
          if (!cancelled) setError(caught instanceof Error ? caught.message : "Could not load the board.");
        })
        .finally(() => { if (!cancelled) setLoading(false); });
    }
    return () => { cancelled = true; };
  }, [setId]);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const base = quickSettingsFromConfig(config);
      const settings = HOST_VOICE_ENABLED ? { ...base, host } : base;
      if (HOST_VOICE_ENABLED) saveHostChoice(host);
      const { roomCode } = await createQuickRoom(setId ? settings : { ...settings, difficulty }, savedSet ?? undefined);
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
            {setId ? "Host for me" : "Quick game"}
          </p>
          <p className="text-white/40 text-xs mt-1">
            {setId
              ? <>Play {savedSet ? <strong>{savedSet.title}</strong> : "your saved board"} with automatic clue selection, answer checking, timers, and scoring. Your saved questions stay unchanged.</>
              : <>We'll generate a fresh board of 5 categories from the question bank.</>}
            {" "}Pick your settings, then put the next screen on the TV —
            players join from there with the room code. You can join and play too.
          </p>
        </div>
      </div>

      {HOST_VOICE_ENABLED && (
        <div className="rounded-2xl border border-white/10 bg-surface p-6">
          <HostPicker value={host} onChange={setHost} disabled={busy} />
        </div>
      )}

      {!setId && (
        <div className="rounded-2xl border border-white/10 bg-surface p-6">
          <DifficultyToggle value={difficulty} onChange={setDifficulty} disabled={busy} />
        </div>
      )}

      {loading ? <Loader2 className="w-6 h-6 animate-spin mx-auto" /> :
        <GameSettingsCard config={config} onChange={setConfig} allowDisableTimers={false} />}

      {error && (
        <div role="alert" className="rounded-xl border border-red-500/30 bg-red-900/20 text-red-300 px-4 py-3 text-sm">
          {error}
        </div>
      )}

      <Button
        variant="gold"
        size="xl"
        onClick={confirm}
        disabled={busy || loading || (!!setId && savedSet?.setId !== setId)}
        className="w-full gap-3 font-display font-black uppercase tracking-wider rounded-2xl"
      >
        <Monitor className="w-5 h-5" />
        {busy ? "Creating room…" : "Continue to TV screen"}
      </Button>
    </div>
  );
}
