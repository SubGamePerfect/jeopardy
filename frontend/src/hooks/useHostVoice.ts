import { useCallback, useEffect, useRef, useState } from "react";
import { fetchHostReveal, fetchHostSheet } from "@/lib/quickGame";
import { clueCue, finalMoment, hostEvents, momentCues, pickCue, resultMoment, validSheet } from "@/lib/hostCues";
import type { Cue, HostSheet, HostSnapshot } from "@/lib/hostCues";
import type { QuickCredentials, QuickInterlude, QuickState } from "./useQuickGame";

const MUTE_KEY = "quick-host-muted-v1";

function silentWav(): string {
  const samples = 800;
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) => [...value].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
  text(0, "RIFF"); view.setUint32(4, 36 + samples * 2, true); text(8, "WAVE"); text(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, samples * 2, true);
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

type Line = { cue: Cue; rate: number; onEnd?: () => void };

function snapshot(game: QuickState, interlude: QuickInterlude | null): HostSnapshot {
  return {
    phase: game.phase,
    activeKey: game.active ? `${game.active.categorySlug}:${game.active.value}` : null,
    chooserId: game.chooserId,
    stealOpen: !!game.active && game.failedPlayerIds.length > 0,
    interludeUntil: interlude?.until ?? null,
    used: game.board.reduce((count, category) => count + category.questions.filter(question => question.used).length, 0),
  };
}

/**
 * Voices the TV: plays the room's pre-rendered host lines in response to game events.
 * Audio only plays on the display, after a click has unlocked it (Start, or the unmute button).
 */
export function useHostVoice(
  credentials: QuickCredentials, game: QuickState | null, interlude: QuickInterlude | null, buzzOpensAt: number | null = null,
  onCalloutDone?: (key: string) => void,
) {
  const enabled = !!credentials.host;
  const [sheet, setSheet] = useState<HostSheet | null>(null);
  const [muted, setMuted] = useState(() => localStorage.getItem(MUTE_KEY) === "1");
  const [blocked, setBlocked] = useState(false);
  const [openingPending, setOpeningPending] = useState(false);
  const [finalAudioPending, setFinalAudioPending] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const queue = useRef<Line[]>([]);
  const playing = useRef<Line | null>(null);
  /** Opens buzzing and starts the clue once the active callout ends (or can't play); safe to call more than once. */
  const finishCallout = useRef<(() => void) | null>(null);
  const calloutDone = useRef(onCalloutDone);
  calloutDone.current = onCalloutDone;
  const heard = useRef(new Set<string>());
  const previous = useRef<HostSnapshot | null>(null);
  const sheetRef = useRef<HostSheet | null>(null);
  const mutedRef = useRef(muted);
  const lastKey = useRef<string | null>(null);
  const stealSeen = useRef(false);
  const awaitingFinalAudio = useRef(false);
  const pendingFinal = useRef<(Cue | undefined)[] | null>(null);
  const clueTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const opensAtRef = useRef(buzzOpensAt);
  opensAtRef.current = buzzOpensAt;
  sheetRef.current = sheet;
  mutedRef.current = muted;

  const element = useCallback(() => {
    if (!audio.current) audio.current = new Audio();
    return audio.current;
  }, []);

  const playNext = useCallback(() => {
    const player = element();
    const next = queue.current.shift();
    if (!next || mutedRef.current) return;
    playing.current = next;
    heard.current.add(next.cue.url);
    player.src = next.cue.url;
    // A new src resets playbackRate to defaultPlaybackRate, so set both; pitch is preserved by default.
    player.defaultPlaybackRate = next.rate;
    player.playbackRate = next.rate;
    player.play().then(() => setBlocked(false)).catch(error => {
      if ((error as DOMException)?.name === "NotAllowedError") {
        setBlocked(true);
        playing.current = null;
        queue.current.unshift(next);
      } else if ((error as DOMException)?.name !== "AbortError") {
        player.dispatchEvent(new Event("ended"));
      }
    });
  }, [element]);

  const stop = useCallback(() => {
    if (clueTimer.current) clearTimeout(clueTimer.current);
    clueTimer.current = null;
    queue.current = [];
    playing.current = null;
    const player = audio.current;
    if (player && !player.paused) player.pause();
  }, []);

  const say = useCallback((cues: (Cue | undefined)[], interrupt = false, rate = 1, onEnd?: () => void) => {
    const lines = cues.filter((item): item is Cue => !!item);
    if (!enabled || mutedRef.current || !lines.length) return;
    if (interrupt) stop();
    const player = element();
    const busy = !player.paused && !player.ended;
    queue.current.push(...lines.map((cue, index) => ({ cue, rate, ...(index === lines.length - 1 && onEnd ? { onEnd } : {}) })));
    if (!busy) playNext();
  }, [element, enabled, playNext, stop]);

  /** Call from a click handler so the browser allows the host to speak. */
  const unlock = useCallback(() => {
    if (!enabled) return;
    const player = element();
    player.src = silentWav();
    player.play().then(() => setBlocked(false)).catch(() => undefined);
  }, [element, enabled]);

  const toggleMute = useCallback(() => {
    if (blocked && !mutedRef.current) {
      unlock();
      return;
    }
    setMuted(current => {
      const next = !current;
      localStorage.setItem(MUTE_KEY, next ? "1" : "0");
      mutedRef.current = next;
      if (next) {
        finishCallout.current?.();
        stop();
        awaitingFinalAudio.current = false;
        pendingFinal.current = null;
        setFinalAudioPending(false);
      }
      return next;
    });
    unlock();
  }, [blocked, stop, unlock]);

  useEffect(() => {
    if (!enabled) return;
    const player = element();
    player.onended = () => {
      const done = playing.current;
      playing.current = null;
      done?.onEnd?.();
      if (!playing.current) playNext();
    };
    return () => {
      player.onended = null;
      player.pause();
      if (clueTimer.current) clearTimeout(clueTimer.current);
    };
  }, [element, enabled, playNext]);

  // Poll the cue sheet until every line is rendered; renders land a few seconds into the game.
  const started = !!game;
  const ready = sheet?.status === "ready";
  useEffect(() => {
    if (!enabled || !started || ready) return;
    let stopped = false;
    const load = () => fetchHostSheet(credentials).then(value => {
      if (!stopped && validSheet(value)) setSheet(value);
    }).catch(() => undefined);
    load();
    const timer = setInterval(load, 2500);
    return () => { stopped = true; clearInterval(timer); };
  }, [credentials, enabled, started, ready]);

  // Wait for the sheet to finish rendering, but only play the opening before the first clue.
  useEffect(() => {
    if (!openingPending || !sheet || sheet.status !== "ready" || !game || game.phase !== "choosing" ||
        game.active || game.board.some(category => category.questions.some(question => question.used)) || muted || blocked) return;
    setOpeningPending(false);
    say([pickCue(sheet.library.welcome, heard.current), sheet.intro]);
  }, [blocked, game, muted, openingPending, say, sheet]);

  useEffect(() => {
    if (!enabled || !game) return;
    const next = snapshot(game, interlude);
    const events = hostEvents(previous.current, next);
    previous.current = next;
    if (next.stealOpen) stealSeen.current = true;
    const current = sheetRef.current;
    const library = current?.library ?? {};
    const maxValue = Math.max(0, ...game.board.flatMap(category => category.questions.map(question => question.value)));
    for (const event of events) {
      if (event.type === "start") {
        setOpeningPending(true);
      } else if (event.type === "clue") {
        lastKey.current = event.key;
        stealSeen.current = false;
        setOpeningPending(false);
        const key = event.key;
        const chooser = game.players.find(player => player.id === game.chooserId)?.name;
        const clue = clueCue(current, key, heard.current, Math.random, chooser);
        const callout = current?.callouts?.[key];
        const wait = (opensAtRef.current ?? 0) - Date.now();
        if (wait > 0) {
          // The callout plays while the buzzer is closed. When it ends, the TV tells the server to open
          // buzzing and the clue starts; the server's own estimate (`wait`) is only the fallback.
          stop();
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            if (finishCallout.current === finish) finishCallout.current = null;
            if (clueTimer.current) clearTimeout(clueTimer.current);
            clueTimer.current = null;
            calloutDone.current?.(key);
            say([clue], true);
          };
          finishCallout.current = finish;
          if (!callout || mutedRef.current) {
            finish();
          } else {
            clueTimer.current = setTimeout(finish, wait);
            say([callout], false, current?.calloutRate ?? 1, finish);
          }
        } else {
          say([clue], true);
        }
      } else if (event.type === "buzz") {
        stop();
      } else if (event.type === "result" && interlude) {
        const key = lastKey.current;
        const stolen = stealSeen.current && interlude.outcome === "correct";
        const pun = interlude.outcome === "correct" && key ? current?.puns[key] : undefined;
        const reaction = pun ?? pickCue(momentCues(current, resultMoment(interlude, maxValue, stolen), interlude.playerName), heard.current);
        const finalResult = interlude.next === "end";
        // Recorded hosts react but never say the answer; the TV shows it.
        const speaksAnswer = interlude.outcome !== "correct" && interlude.next !== "steal" && !!key && !current?.recorded;
        const reveal = speaksAnswer && key ? current?.reveals[key] : undefined;
        const fetchReveal = () => {
          if (reveal) return Promise.resolve(reveal);
          if (!speaksAnswer || !key) return Promise.resolve(undefined);
          const [slug, value] = [key.slice(0, key.lastIndexOf(":")), Number(key.slice(key.lastIndexOf(":") + 1))];
          return fetchHostReveal(credentials, slug, value);
        };
        const finishFinalAudio = () => {
          awaitingFinalAudio.current = false;
          if (pendingFinal.current) {
            const lines = pendingFinal.current;
            pendingFinal.current = null;
            if (!lines.some(Boolean) || mutedRef.current) setFinalAudioPending(false);
            else say(lines, false, 1, () => setFinalAudioPending(false));
          } else setFinalAudioPending(false);
        };
        if (finalResult) {
          awaitingFinalAudio.current = true;
          setFinalAudioPending(true);
          const playReveal = () => {
            void fetchReveal().then(cue => {
              const valid = cue && typeof cue === "object" && "url" in cue ? cue as Cue : undefined;
              if (!valid || mutedRef.current) finishFinalAudio();
              else say([valid], false, 1, finishFinalAudio);
            }).catch(() => finishFinalAudio());
          };
          if (!reaction || mutedRef.current) playReveal();
          else say([reaction], true, 1, playReveal);
        } else {
          say([reaction], true);
          if (speaksAnswer) {
            void fetchReveal()
              .then(cue => { if (cue && typeof cue === "object" && "url" in cue) say([cue as Cue]); })
              .catch(() => undefined);
          }
        }
      } else if (event.type === "end") {
        const scores = game.players.map(player => player.score);
        const moment = finalMoment(scores, maxValue);
        const top = Math.max(...scores);
        const leaders = game.players.filter(player => player.score === top);
        const winner = leaders.length === 1 ? current?.names[leaders[0].name]?.winner : undefined;
        const lines = [moment ? pickCue(library[moment], heard.current) : undefined, winner];
        if (awaitingFinalAudio.current) {
          pendingFinal.current = lines;
          setFinalAudioPending(true);
        } else if (lines.some(Boolean) && !mutedRef.current) {
          setFinalAudioPending(true);
          say(lines, false, 1, () => setFinalAudioPending(false));
        }
      }
    }
  }, [credentials, enabled, game, interlude, say, stop]);

  return { enabled, muted, blocked, finalAudioPending, toggleMute, unlock };
}
