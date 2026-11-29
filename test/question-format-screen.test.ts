import { formatFlags } from '../lambda/question-bank/format-screen';

describe('question format screening', () => {
  test('flags explicit media and category dependencies', () => {
    expect(formatFlags('This scientist, seen here, discovered radium', 'Marie Curie')).toContain('external-media');
    expect(formatFlags('Listen to this recording', 'A song')).toContain('external-media');
    expect(formatFlags('What is the name of this Mr Man character?', 'A character')).toContain('external-media');
    expect(formatFlags('What is the name of this character in Hamlet, the prince of Denmark?', 'Hamlet'))
      .toContain('external-media');
    expect(formatFlags('Each answer must rhyme with blue', 'shoe')).toContain('category-context');
    expect(formatFlags('(A member of the Clue Crew demonstrates a machine.) Identify this device', 'lever'))
      .toContain('external-media');
    expect(formatFlags('1949:Oceania', 'An author')).toContain('category-context');
    expect(formatFlags('Peru,Poland,Papua New Guinea', 'A country')).toContain('category-context');
    expect(formatFlags('In 1949: which novel was published?', 'A novel')).not.toContain('category-context');
    expect(formatFlags('Which countries border France, Spain, and Germany?', 'A country'))
      .not.toContain('category-context');
  });

  test('flags answer forms that strict matching might mishandle', () => {
    for (const answer of ['a gherkin', '"Tortilla Flat"', '(Flying) Squirrel', 'Rambo & Rocky', 'horse racing – courses']) {
      expect(formatFlags('An ordinary clue', answer)).toContain('answer-format');
    }
    expect(formatFlags('What does the acronym SCUBA mean?', 'self contained underwater breathing apparatus'))
      .toContain('answer-format');
    expect(formatFlags('What was distinctive about the album?', 'It was the first for years to consist entirely of new compositions'))
      .toContain('answer-format');
    expect(formatFlags('Which film?', "'A Film'")).toContain('answer-format');
    expect(formatFlags('Who wrote it?', "O'Brien")).toEqual([]);
    expect(formatFlags('What did this person do?', 'He founded the movement in 1892')).toContain('answer-format');
    expect(formatFlags('What pronoun is used?', 'he')).not.toContain('answer-format');
    expect(formatFlags('Who was the father of Edward VI?', 'Henry VIII')).toEqual([]);
  });

  test('does not claim to verify facts or detect all dependent clues', () => {
    expect(formatFlags('What is the Taj Majal made of?', 'marble')).toEqual([]);
  });

  test('flags obvious incomplete, multi-part, and time-dependent material', () => {
    expect(formatFlags("What is the name of Dorothy's dog in", 'Toto')).toContain('incomplete-clue');
    expect(formatFlags('Name a year in the life of this artist', '1832 - 1883'))
      .toEqual(expect.arrayContaining(['multi-part', 'answer-format']));
    expect(formatFlags("When is Halley's comet next due to appear?", '2062')).toContain('time-sensitive');
    expect(formatFlags('For a point each, name the neighboring states', 'A, B and C')).toContain('multi-part');
    expect(formatFlags('Proverbial place------------------OLD---- -O-L', 'Answer')).toContain('incomplete-clue');
    expect(formatFlags('Who are the current champions?', 'A team')).toContain('time-sensitive');
    expect(formatFlags('He holds the record for goals', 'A player')).toContain('time-sensitive');
    expect(formatFlags('Which national team does this player play for?', 'Team')).toEqual([]);
    expect(formatFlags('This player plays for which national team?', 'A team')).toContain('time-sensitive');
    expect(formatFlags('Which author -LRB- unsuccessful -RRB- wrote this?', 'A writer')).toContain('incomplete-clue');
    expect(formatFlags('Which state?', 'new south wales nsw')).toContain('answer-format');
  });
});
