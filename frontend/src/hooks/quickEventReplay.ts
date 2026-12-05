export type QuickEvent = { sequence: number; type: string; playerName?: string; answer?: string };

export interface QuickEventReplay {
  cursor: number;
  latestSequence: number;
  notice: string | null;
}

export function applyQuickEventPage(
  previous: QuickEventReplay,
  page: { events: QuickEvent[]; nextSequence: number; latestSequence: number },
): QuickEventReplay {
  if (page.nextSequence > page.latestSequence ||
      (page.events.length > 0 && page.events[page.events.length - 1].sequence !== page.nextSequence) ||
      (page.events.length === 0 && page.nextSequence > previous.cursor) ||
      page.events.some((event, index) => index > 0 && event.sequence !== page.events[index - 1].sequence + 1)) {
    throw new Error("Invalid game event page.");
  }
  const pending = page.events.filter(event => event.sequence > previous.cursor);
  if (pending.length && pending[0].sequence !== previous.cursor + 1) {
    throw new Error("Game updates are incomplete; retrying sync.");
  }
  // Answer results are shown by the full-screen result moment, so only session notices live here.
  const notice = pending.some(item => item.type === "clue_presented") ? null : previous.notice;
  return {
    cursor: pending.length ? pending[pending.length - 1].sequence : previous.cursor,
    latestSequence: Math.max(previous.latestSequence, page.latestSequence),
    notice,
  };
}
