import { parseSearchQaRecord } from '../lambda/question-bank/searchqa';
import { parseQuasarTRecord } from '../lambda/question-bank/quasar';
import { questionFingerprint, questionRevision } from '../lambda/question-bank/records';
import { matchesAnswer } from '../lambda/game/answers';
import { openTdbRejection, parseOpenTdbRecord } from '../lambda/question-bank/opentdb';
import { prepareRecord } from '../bin/topic-bank-prepare';

describe('trivia source adapters', () => {
  test('preserves SearchQA metadata without copying search snippets', () => {
    const result = parseSearchQaRecord({
      category: 'History', air_date: '2000-01-01', question: 'Synthetic clue',
      value: '$200', answer: 'Synthetic answer', round: 'Jeopardy!', show_number: 1,
      search_results: [{ snippet: 'Unlicensed evidence' }],
    }, 'v1', 'source-record-1');
    expect(result).toMatchObject({
      originalCategory: 'History', originalValue: '$200', showNumber: '1',
      question: { sources: [{
        dataset: 'searchqa', datasetVersion: 'v1', recordId: 'source-record-1',
        original: { category: 'History', value: '$200', round: 'Jeopardy!', airDate: '2000-01-01', showNumber: '1' },
      }] },
    });
    expect(JSON.stringify(result)).not.toContain('Unlicensed');
  });

  test('parses Quasar-T question and answer without copying context', () => {
    const result = parseQuasarTRecord({
      uid: 'record-1', question: 'Synthetic question?', answer: 'Synthetic answer', context_short: [{ content: 'Unverified evidence' }],
    }, 'v1');
    expect(result).toMatchObject({
      clue: 'Synthetic question?', answer: 'Synthetic answer',
      sources: [{ dataset: 'quasar-t', datasetVersion: 'v1', recordId: 'record-1' }],
    });
    expect(JSON.stringify(result)).not.toContain('Unverified');
  });

  test('normalizes SearchQA escaped apostrophes in answers', () => {
    const raw = {
      category: 'Literature', air_date: '2000-01-01', question: 'Synthetic clue \\ path',
      value: '$200', answer: "A character\\'s \\ path", round: 'Jeopardy!', show_number: 1,
    };
    const result = parseSearchQaRecord(raw, 'v1', 'source-record-1').question;
    const normalized = "A character's \\ path";
    expect(raw.answer).toBe("A character\\'s \\ path");
    expect(result.clue).toBe(raw.question);
    expect(result.answer).toBe(normalized);
    expect(matchesAnswer(normalized, result.answer)).toBe(true);
    expect(result.id).toBe(questionFingerprint(raw.question, normalized));
    expect(result.id).not.toBe(questionFingerprint(raw.question, raw.answer));
    expect(result.revision).toBe(questionRevision(raw.question, normalized, []));
    expect(result.revision).not.toBe(questionRevision(raw.question, raw.answer, []));
    expect(parseSearchQaRecord({ ...raw, answer: normalized }, 'v1', 'source-record-1').question).toEqual(result);
  });

  test('decodes printable Quasar-T Unicode escapes without changing raw data or unrelated escapes', () => {
    const raw = { uid: 'record-1', question: 'Where is caf\\u00e9?', answer: 'caf\\u00e9 \\u2013 \\x20 \\\\u0041 \\u0000 \\ud800' };
    const question = parseQuasarTRecord(raw, 'v1');
    const clue = 'Where is café?';
    const answer = 'café – \\x20 \\\\u0041 \\u0000 \\ud800';
    expect(raw.answer).toBe('caf\\u00e9 \\u2013 \\x20 \\\\u0041 \\u0000 \\ud800');
    expect(question.clue).toBe(clue);
    expect(question.answer).toBe(answer);
    expect(question.id).toBe(questionFingerprint(clue, answer));
    expect(question.id).not.toBe(questionFingerprint(raw.question, raw.answer));
    expect(question.revision).toBe(questionRevision(clue, answer, []));
    expect(matchesAnswer(answer, question.answer)).toBe(true);
    expect(parseQuasarTRecord({ ...raw, question: clue, answer }, 'v1')).toEqual(question);
  });

  test('decodes Open Trivia DB items and keeps only those askable without their options', () => {
    const encode = (text: string) => encodeURIComponent(text);
    const item = (question: string, answer: string, type = 'multiple') => ({
      type, difficulty: 'easy', category: encode('Entertainment: Music'),
      question: encode(question), correct_answer: encode(answer), incorrect_answers: [encode('Other')],
    });
    const question = parseOpenTdbRecord(item('Which singer was featured in Avicii\'s "Wake Me Up"?', 'Aloe Blacc'), 'opentdb-1');
    expect(question).toMatchObject({
      clue: 'Which singer was featured in Avicii\'s "Wake Me Up"?', answer: 'Aloe Blacc',
      sources: [{ dataset: 'opentdb', datasetVersion: 'opentdb-1' }],
    });
    expect(parseOpenTdbRecord(item('Which singer was featured in Avicii\'s "Wake Me Up"?', 'Aloe Blacc'), 'opentdb-1').sources[0].recordId)
      .toBe(question.sources[0].recordId);
    expect(parseOpenTdbRecord({ ...item('x', 'y'), question: 'Who sang &quot;Halo&quot;?', correct_answer: 'Beyonc%C3%A9' }, 'v'))
      .toMatchObject({ clue: 'Who sang "Halo"?', answer: 'Beyoncé' });

    expect(openTdbRejection(item('Which singer was featured in Avicii\'s "Wake Me Up"?', 'Aloe Blacc'))).toBeUndefined();
    expect(openTdbRejection(item('The Sun is a star.', 'True', 'boolean'))).toBe('true-false');
    for (const stem of ['Which of these is a woodwind instrument?', 'Which of the following was not a Beatle?',
      'Gene Autry recorded all but which Christmas song?', 'Which planet is NOT a gas giant?',
      'Which country was never part of the USSR?', 'In Romance of the Three Kingdoms, who was not a member of the Peach Garden Oath?']) {
      expect(openTdbRejection(item(stem, 'Answer'))).toBe('option-dependent');
    }
    expect(openTdbRejection(item('Which planets are gas giants?', 'All of the above'))).toBe('option-dependent');

    expect(prepareRecord({ dataset: 'opentdb', version: 'v', record: item('Which of these is a woodwind?', 'Oboe') }))
      .toEqual({ reason: 'option-dependent' });
    expect(prepareRecord({ dataset: 'opentdb', version: 'v', record: item('Which Nirvana album had a naked baby on the cover?', 'Nevermind') }).question)
      .toMatchObject({ answer: 'Nevermind', sources: [{ dataset: 'opentdb' }] });
  });

  test('rejects invalid source records', () => {
    expect(() => parseSearchQaRecord({}, 'v1', '1')).toThrow('show_number');
    expect(() => parseQuasarTRecord({ uid: '1', question: 'Question' }, 'v1')).toThrow('answer');
  });
});
