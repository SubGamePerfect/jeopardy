export interface Standing {
  id: string;
  name: string;
  score: number;
  /** Competition rank: tied players share a rank and the next rank is skipped (1, 1, 3). */
  rank: number;
  winner: boolean;
}

export function rankStandings(
  finalScores: Record<string, number>,
  players: { connId: string; playerName: string }[],
): { standings: Standing[]; winners: Standing[] } {
  const sorted = Object.entries(finalScores).sort(([, a], [, b]) => b - a);
  const standings: Standing[] = [];
  sorted.forEach(([id, score], index) => {
    const previous = standings[index - 1];
    const rank = previous && previous.score === score ? previous.rank : index + 1;
    const name = players.find((player) => player.connId === id)?.playerName ?? id;
    standings.push({ id, name, score, rank, winner: rank === 1 });
  });
  return { standings, winners: standings.filter((standing) => standing.winner) };
}

export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
}
