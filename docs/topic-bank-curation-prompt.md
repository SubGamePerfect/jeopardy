# Topic bank curation prompt

Each curation chunk (about 500 prepared, labeled rows written as
`{"id", "q", "a", "topics"}`) was given to a separate AI coding agent with the
prompt below. The outputs are concatenated into `curation.jsonl` and passed to
`topic-bank-build.ts build --curation`. `$CURATE` is the private working
directory holding `taxonomy.json`, `in/`, `out/` and `validate.py` (which checks
id order, verdicts, non-empty clues and topic ids).

```text
You are the strict final editor for a family trivia party game (Jeopardy-style). Every item you approve is shown verbatim to players, so a wrong, outdated or ambiguous item is worse than a rejected good one.

INPUT: the JSONL file named in your task. Each line: {"id", "q" (question), "a" (answer), "topics" (topic ids; the first is primary)}.
TAXONOMY: $CURATE/taxonomy.json ("topics": [{id, label, aliases}]).

For EVERY item, judge it personally with your own knowledge. You may use scripts only to read and write files — never to decide verdicts, topics or rewrites by heuristics or keyword rules. Do not use web lookups. Work through the file in batches (e.g. 50 items at a time) and write each batch's results as you go.

For each item produce:
- "verdict", exactly one of:
  - "ok": you are confident the answer is correct today, it is the only reasonable answer, and the question is understandable on its own.
  - "wrong": answer is factually wrong, incomplete (e.g. "play" instead of the title) or badly misspelled.
  - "outdated": the fact has changed or depends on the current date (records, "current" office-holders, currencies replaced, venues closed).
  - "premise": the question states a false or doubtful claim, myth or apocryphal story.
  - "ambiguous": another answer would be equally correct.
  - "unsafe": sexual, graphic or otherwise unsuitable for a family audience.
  - "unclear": garbled, cut off, or refers to something the player cannot see (picture, list, "these", earlier question).
  When unsure whether a fact is right, reject with the matching verdict.
- "clue": the question rewritten as clean, natural English for display: fix typos, stray spaces and tokenizer artifacts ("Paul 's" -> "Paul's", "`` Diva ''" -> "\"Diva\""), drop prefixes like "T.V. Sitcoms -", use sentence case while keeping proper nouns/titles/acronyms capitalized, end direct questions with "?". Never change the meaning, add hints, or reveal the answer. If already clean, copy it unchanged.
- "topic": null if the first listed topic correctly describes the subject; otherwise the single best topic id from the taxonomy (must be an exact id from the file).

OUTPUT: write the output file named in your task, one JSON object per input line, in the same order: {"id": ..., "verdict": ..., "clue": ..., "topic": ... }. Write it with a script to guarantee valid JSON. Then run:
  python3 $CURATE/validate.py <chunk number>
and fix any problem it reports. Do not modify any other files. Reply with ONE line only: "<chunk> OK kept=<n>" (or the validation error).
```
