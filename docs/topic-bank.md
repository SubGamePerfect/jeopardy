# Topic bank: automated question generation

The set builder can fill a category's empty clues, create a category (named or
random), or generate a full 5×5 board. Questions come from a pre-labeled bank of
TriviaQA, Quasar-T and Open Trivia DB questions (SearchQA is excluded). When the
bank cannot fill a slot, an optional fallback writes a clue from Wikipedia.

Open Trivia DB questions are licensed CC BY-SA 4.0. The Home page carries the
required attribution; keep it while any `opentdb` question is in the active bank.
See [question-bank-sources.md](question-bank-sources.md#open-trivia-db).

## Editing a set

The editor centers on the board, with one summary of how many clues are ready.
Select a dollar-value tile to write or edit its clue and answer. Changes save
automatically; **Done** returns to My Sets.

- **Add category** opens a dialog for a topic and optional private hint.
  Choose **Write my own** to add empty slots, or **Generate clues** to fill
  the new category. Hints are never shown to players.
- **Surprise category** generates a category without requiring a topic.
  An empty set also offers **Generate a full board**.
- **Fill blanks** under a category opens generation settings for its completely
  empty slots. Existing or partially written clues are not overwritten.
- To replace a single clue, open it and choose **Delete clue**, then use
  **Fill blanks** to generate a new one for that slot.
- Select a category title to edit its private hint or delete the category.
  Deletion requires confirmation.

Generation uses a single activity/result message above the board. Results
describe the clues added and any slots left empty; failures offer a next step.
Interpretation and error details are collapsed by default, separate from the
category form. Source links and bank-question reporting remain available under
**Source & reporting** in the clue editor.

## How it works

1. **Offline labeling** (`bin/enrich-questions-bedrock.py label`). Amazon Nova 2
   Lite tags each question with 1–3 taxonomy topics (`lambda/question-bank/taxonomy.ts`),
   an answer type, an estimated percent of adult players who would answer
   correctly, an optional cleaned display answer and quality flags
   (time-sensitive, ambiguous, offensive, …). Flagged rows are dropped.
2. **Embedding** (`… embed`). Titan Text Embeddings v2 (256 dimensions) embeds
   each clue and answer.
3. **Curation.** Every labeled row is judged by an AI coding agent
   ([prompt](topic-bank-curation-prompt.md)): a verdict (`ok`, `wrong`,
   `outdated`, `premise`, `ambiguous`, `unsafe` or `unclear`), a copy-edited
   display clue and an optional corrected topic. Only `ok` rows are built. The
   build also repairs answer casing from aliases and drops answers that are still
   unedited lowercase phrases or long all-caps words (these are often misspelled).
4. **Era and audience labels** (`… era`, optional). Nova 2 Lite tags each kept
   question with the decade it is about (or none for timeless facts) and an
   audience: `school`, `pop-culture` or `specialist`. These add two optional
   columns to the index. Older indexes without them still load.
5. **Index build** (`bin/topic-bank-build.ts build`). Produces a versioned index:
   `meta.json.gz` (questions, topics, difficulty band) and `vectors.i8` (int8
   vectors). Dollar values come from percent-correct bands: easier questions are
   cheaper. Each question also gets a "board topic" when its embedding agrees with
   its primary tag; board-ready topics feed random categories and full boards.
6. **Serving.** The generate Lambda loads the active index from S3 once per warm
   container (about 1.7 GB of memory).
   - *Full board / random category:* picks board-ready topics and samples one
     question per value, preferring questions the player has not seen and that
     were used least recently globally. A category never repeats an answer
     (answers and aliases are compared after normalization). With era labels,
     Party boards (the default difficulty) draw pop-culture and post-2000 topics
     more often and prefer such questions within a topic, and avoid specialist
     questions. Classic boards are unaffected. A time-range request uses the era
     when a clue names no year.
   - *Named category or fill:* Nova interprets the name (topic, wordplay or
     ambiguous), the seed is embedded and searched, Nova checks which candidates
     fit, and an assignment step matches questions to values by difficulty.
     Candidates that share an answer with each other or with the category's
     existing clues are skipped. Seed
     interpretations are cached in DynamoDB.
   - *Grounded fallback* (`GROUNDED_GENERATION=on`): for values still empty,
     Nova writes clues from Wikipedia introductions; each must quote an evidence
     sentence containing the answer and pass a separate verification call.
     These are saved with `bankOrigin.generated`; their reference link is
     available under **Source & reporting** in the clue editor. They are not
     added to the bank or usage history.
7. **Usage history.** Saving generated content records per-user and global use
   atomically with the category write, so the same player rarely sees a repeat.
8. **Reports.** `POST /questions/report` records one report per user; the
   reporter stops seeing the question, and three reports exclude it for everyone.

## Limits

- 30 generation requests per user per day and 3,000 globally
  (`GENERATION_USER_DAILY_LIMIT`, `GENERATION_GLOBAL_DAILY_LIMIT`); excess
  requests return 429.
- Requests must finish within API Gateway's 30-second limit; the Lambda timeout
  is 29 seconds. Alarms fire on 5 errors in 5 minutes or p90 latency ≥ 25 s.

## Quality gate

`bin/quality-gate.py` samples unflagged, labeled questions per source, retrieves
Wikipedia passages and asks Amazon Nova Pro (a different model from the labeler)
whether each answer is correct, the clue self-contained and unambiguous, the
content family-safe and the primary topic accurate. A source ships only if the
Wilson 95% lower bound of its playable rate is at least 0.85.

This is automated review. It is not human verification and the reviewer makes
mistakes in both directions; do not describe bank questions as human-reviewed.

Results for `tb-20261128b` (200 sampled questions per source):

| Stage | TriviaQA | Quasar-T |
| --- | --- | --- |
| Raw labeled bank, strict review (Wilson lower bound) | 0.822 — fail | 0.712 — fail |
| After curation, `ok` rows only (precision / lower bound) | 0.965 / 0.926 — pass | 0.924 / 0.871 — pass |

The strict review is an independent AI judgment of each sampled item; the
curated figures measure how many curated `ok` rows that review also accepts.
The TriviaQA sample overlaps the chunk used to settle the curation prompt, so
its figure may be slightly optimistic. SearchQA was never cleared.

Published bank: 81,909 questions from 100,087 prepared rows; 163 board topics
(146 with at least 100 questions). Seed benchmark: 48 of 50 named categories
filled completely (the two misses were a living celebrity and a wordplay
category), p50 1.2 s and p90 1.9 s. The generate Lambda peaked at 466 MB, with a
388 ms init and about 3.8 s for the first request on a cold container.

## Runbook

Run from the repository root with AWS credentials for the target account.

```sh
# 1. Prepare, label, embed and build ($DATA is a private working directory)
npx ts-node bin/topic-bank-prepare.ts $DATA/ingested.json $DATA/prepared.jsonl
npx ts-node bin/topic-bank-build.ts taxonomy --out $DATA/taxonomy.json
python bin/enrich-questions-bedrock.py label $DATA/prepared.jsonl $DATA/labels.jsonl --taxonomy $DATA/taxonomy.json
# Rerun label once more to retry rows that failed validation.
python bin/enrich-questions-bedrock.py embed $DATA/prepared.jsonl $DATA/labels.jsonl $DATA/embeddings.jsonl
# Curate in chunks with docs/topic-bank-curation-prompt.md, then concatenate to $DATA/curation.jsonl.
# Era/audience labels for curated rows (resumable; rerun to retry errors).
python bin/enrich-questions-bedrock.py era $DATA/prepared.jsonl $DATA/labels.jsonl $DATA/eras.jsonl \
  --keep $DATA/curation.jsonl
npx ts-node bin/topic-bank-build.ts build --prepared $DATA/prepared.jsonl --labels $DATA/labels.jsonl \
  --embeddings $DATA/embeddings.jsonl --curation $DATA/curation.jsonl --eras $DATA/eras.jsonl \
  --sources triviaqa,quasar-t,opentdb --version tb-YYYYMMDD --out $DATA/index-tb-YYYYMMDD
# Review $DATA/index-tb-YYYYMMDD/report.json (band counts, board-ready topics ≥ 5, eraLabeled).

# Open Trivia DB: download verified questions (rate limited, about 10 minutes), then
# prepare, label, embed and era-tag them as above. Instead of agent curation, run
#   python bin/enrich-questions-bedrock.py polish … --sources opentdb
# and append its {id, clue, verdict} rows to the curation file.
npx ts-node bin/opentdb-fetch.ts $DATA/opentdb-raw.json

# 2. Quality gate
python bin/quality-gate.py sample --prepared … --labels … --per-source 200 --out sample.jsonl
python bin/quality-gate.py review --sample sample.jsonl --out review.jsonl   # rerun to retry errors
python bin/quality-gate.py report --reviews review.jsonl --examples

# 3. Publish to a stack (bucket and table names are stack outputs)
npx ts-node bin/topic-bank-build.ts stage --dir $DATA/index-tb-YYYYMMDD --bucket <QuestionIndexBucketName>
npx ts-node bin/topic-bank-build.ts activate --version tb-YYYYMMDD --bucket <QuestionIndexBucketName> --table <QuestionBankTableName>

# 4. Benchmark seed mapping against the activated bank
npx ts-node bin/seed-benchmark.ts --bucket <QuestionIndexBucketName> --table <QuestionBankTableName> --out bench.json
```

Warm Lambdas re-read the active pointer every 30 seconds, so activation and
rollback take effect without a deploy.

Deploy the Lambda code before activating an index that contains `opentdb`
questions or era columns: older code rejects those rows. For the same reason,
roll the index back before rolling the code back.

On `JeopardyStack` only `QuestionIndexBucketName` is a stack output. Look up the
table from its logical id:

```bash
aws cloudformation describe-stack-resources --stack-name JeopardyStack \
  --query "StackResources[?starts_with(LogicalResourceId,'QuestionBankTable')].PhysicalResourceId" --output text
```

### Rollback

- `topic-bank-build.ts rollback --table …` restores the previous pointer.
- `topic-bank-build.ts deactivate --table …` disables bank generation (requests
  return 503); manual editing keeps working.
- Disable only the Wikipedia fallback by deploying with
  `-c groundedGeneration=false`.

## Costs

One-time build of `tb-20261128b` (AWS Bedrock, us-east-1):

| Step | Cost |
| --- | --- |
| Nova 2 Lite labeling, 100k rows | $12.92 |
| Titan v2 embedding | $0.04 |
| Quality-gate reviews and clue-polish trials | about $1 |
| Curation (AI coding agents, no Bedrock calls) | $0 |

Serving: a full board or random category makes no model calls. A named category
or fill makes one cached seed interpretation, one embedding and one or two Nova
fit-check calls (fractions of a cent). S3 storage for the 32 MB index is
negligible.
