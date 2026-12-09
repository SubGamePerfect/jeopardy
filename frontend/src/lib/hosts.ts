import { HOST_PREVIEWS } from "./hostPreviews";

/** Must match HOSTS and RECORDED_HOSTS in lambda/host/hosts.ts; previews come from bin/host-library.ts and bin/recorded-host.ts. */
export interface HostOption {
  id: string;
  name: string;
  blurb: string;
  preview?: string;
}

export const NO_HOST = "none";

export const HOST_OPTIONS: HostOption[] = [
  {
    id: "chris",
    name: "Chris",
    blurb: "Dry, sarcastic, and unimpressed by easy misses. Roasts wrong answers, hypes big wins.",
    preview: HOST_PREVIEWS.chris,
  },
  {
    id: "jason",
    name: "Jason",
    blurb: "Dry, monotone, and extremely brief. Won't read your clues. \"Yeah, okay.\"",
    preview: HOST_PREVIEWS.jason,
  },
];

const STORAGE_KEY = "quick-host-v1";

export function savedHostChoice(): string {
  const saved = localStorage.getItem(STORAGE_KEY);
  return saved === NO_HOST || HOST_OPTIONS.some(option => option.id === saved) ? saved! : HOST_OPTIONS[0]?.id ?? NO_HOST;
}

export function saveHostChoice(choice: string): void {
  localStorage.setItem(STORAGE_KEY, choice);
}
