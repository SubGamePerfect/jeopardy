import {
  attributeTokens, Clip, dedupe, inOrder, joinFragments, orderKey, packBatches, parseSilences, pickPerMoment, splitOnSeparators, spokenText,
} from '../bin/recorded-host-lines';

const clip = (id: number, text: string, start = id, length = 0.8): Clip => ({ id, text, start, end: start + length });

describe('cutting a voice-line compilation', () => {
  test('only separator-length silence cuts, so a paused line ("ya… sure") stays one clip', () => {
    const log = [
      '[silencedetect] silence_start: 1.0', '[silencedetect] silence_end: 1.3 | silence_duration: 0.3',
      '[silencedetect] silence_start: 2.0', '[silencedetect] silence_end: 2.5 | silence_duration: 0.5',
      '[silencedetect] silence_start: 3.0', '[silencedetect] silence_end: 3.05 | silence_duration: 0.05',
    ].join('\n');
    expect(splitOnSeparators(parseSilences(log), 4)).toEqual([{ start: 0, end: 2 }, { start: 2.5, end: 4 }]);
  });

  test('batched transcription attributes each word to the clip it was spoken in', () => {
    const batches = packBatches([{ start: 0, end: 1 }, { start: 5, end: 6 }, { start: 9, end: 34 }], 28, 1.5);
    expect(batches.map(batch => batch.clipIds)).toEqual([[0, 1], [2]]);
    expect(batches[0].offsets).toEqual([0, 2.5]);
    const texts = attributeTokens(batches[0], [1, 1], [
      { from: 0.1, to: 0.5, text: ' Yeah' }, { from: 0.6, to: 1.1, text: ' okay.' },
      { from: 1.7, to: 1.8, text: '[_BEG_]' }, { from: 2.6, to: 3.2, text: ' Nope.' },
    ]);
    expect(texts).toEqual(['Yeah okay.', 'Nope.']);
  });

  test('order keys ignore stage directions and Whisper spelling variants', () => {
    expect(orderKey('*sighs* All right, OK.')).toBe('alright okay');
    expect(orderKey('[MUSIC]')).toBe('');
  });

  test('a line cut at a long pause is rejoined; an unsorted line after a normal gap stays its own line', () => {
    expect(inOrder(['a', 'b', 'x', 'c', 'd'])).toEqual([true, true, false, true, true]);
    // "Alright! Now pay attention." was cut at a 0.42 s pause; "Dumbass" is just out of sort order.
    const clips = [clip(0, 'Already?', 0, 1), clip(1, 'Alright!', 1.5, 0.5), clip(2, 'Now pay attention.', 2.42, 1),
      clip(3, '[MUSIC]', 4, 1), clip(4, 'Dumbass', 5.5, 0.5), clip(5, 'Come on.', 6.5, 0.5), clip(6, 'Cool.', 8, 9)];
    expect(joinFragments(clips).map(item => [item.text, item.start, item.end])).toEqual([
      ['Already?', 0, 1], ['Alright! Now pay attention.', 1.5, 3.42], ['Dumbass', 5.5, 6], ['Come on.', 6.5, 7],
    ]);
    expect(spokenText('. Alright, fine')).toBe('Alright, fine');
  });

  test('duplicate wordings keep the shortest take; moments take the best fits, shortest first', () => {
    const short = clip(1, 'Yeah, okay.', 10, 0.5);
    expect(dedupe([clip(0, 'yeah okay', 0, 1.2), short, clip(2, 'Nope.')]).map(item => item.id)).toEqual([1, 2]);
    const picked = pickPerMoment([
      { clip: clip(0, 'a', 0, 2), moment: 'correct', fit: 0.9 },
      { clip: clip(1, 'b', 0, 0.5), moment: 'correct', fit: 0.88 },
      { clip: clip(2, 'c', 0, 0.4), moment: 'correct', fit: 0.5 },
      { clip: clip(3, 'd', 0, 0.4), moment: 'wrong', fit: 0.8 },
    ], { correct: 2, wrong: 5 }, 0.55);
    expect(picked.correct.map(item => item.id)).toEqual([1, 0]);
    expect(picked.wrong.map(item => item.id)).toEqual([3]);
  });

  test('a share of each moment goes to long lines, which brevity would otherwise crowd out', () => {
    const short = [0, 1, 2, 3].map(id => ({ clip: clip(id, 'Nope.', 0, 0.4), moment: 'wrong', fit: 0.9 }));
    const long = [4, 5].map(id => ({ clip: clip(id, 'Do you have any idea how dumb you look', 0, 2), moment: 'wrong', fit: 0.8 }));
    const picked = pickPerMoment([...short, ...long], { wrong: 4 }, 0.55, { words: 5, share: 0.25 });
    expect(picked.wrong.map(item => item.id)).toEqual([0, 1, 2, 4]);
  });
});
