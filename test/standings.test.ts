const { joinNames, rankStandings }: typeof import('../frontend/src/lib/standings.js', {
  with: { 'resolution-mode': 'import' }
}) = require('../frontend/src/lib/standings');

describe('final standings', () => {
  const players = ['A', 'B', 'C', 'D'].map(name => ({ connId: name.toLowerCase(), playerName: name }));

  test('tied leaders all win and share first place, and the next rank is skipped', () => {
    const { standings, winners } = rankStandings({ a: 800, b: 1200, c: 1200, d: 300 }, players);
    expect(winners.map(winner => winner.name).sort()).toEqual(['B', 'C']);
    expect(standings.map(standing => [standing.name, standing.rank])).toEqual(
      expect.arrayContaining([['B', 1], ['C', 1], ['A', 3], ['D', 4]]));
    expect(joinNames(['B', 'C', 'D'])).toBe('B, C & D');
  });

  test('a single leader is the only winner', () => {
    const { winners } = rankStandings({ a: -100, b: 0 }, players);
    expect(winners.map(winner => winner.name)).toEqual(['B']);
  });
});
