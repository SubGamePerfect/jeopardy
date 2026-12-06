# Question-bank source review

The planned question bank requires TriviaQA, SearchQA, and Quasar-T. On
2026-11-27 the project owner stated that they had verified compliance with the
datasets' terms and authorized proceeding. This is the owner's attestation; it
is not an independent legal conclusion or a record of the specific versions,
terms, evidence, or permitted uses. Noncommercial use alone does not establish
permission to copy or redistribute underlying material.

| Source | Current evidence | Remaining work |
| --- | --- | --- |
| [TriviaQA](https://nlp.cs.washington.edu/triviaqa/) | The [repository](https://github.com/mandarjoshi90/triviaqa) describes its code and data as Apache 2.0, while the publisher says it does not own the copyright in the questions and documents. The [example record](https://raw.githubusercontent.com/mandarjoshi90/triviaqa/master/samples/triviaqa_sample.json) includes aliases and search-result metadata. | Record the exact release and scope of the owner's review for material to be retained and served. |
| [SearchQA](https://github.com/nyu-dl/dl4ir-searchQA) | The project identifies its questions as derived from Jeopardy material. Its [paper](https://arxiv.org/abs/1704.05179) describes retrieved snippets that may be irrelevant. A [dataset loader](https://huggingface.co/datasets/kyunghyuncho/search_qa/raw/main/search_qa.py) documents fields, while the [dataset card](https://huggingface.co/datasets/kyunghyuncho/search_qa) identifies its license as unknown. | Confirm access to the intended dataset release and permissions covering both questions and any retained snippets. |
| [Quasar-T](https://arxiv.org/abs/1707.03904) | The paper describes trivia questions collected from internet sources and ClueWeb09 as background search material. A [dataset loader](https://huggingface.co/datasets/sagnikrayc/quasar/raw/main/quasar.py) documents fields and points to the CMU release. | Verify availability and the rights for underlying questions and any evidence to retain. A license on a loader or mirror is not proof of rights to every underlying question. |

This review is not legal advice or an independent conclusion that any source
is licensed. Publication requires a version-specific clearance record for each
source, including the scope, supporting evidence and approver. The owner's
attestation does not supply those details; do not invent them. All three sources
are required for the planned release. Do not copy search snippets or evidence
merely because their dataset references them.

## Open Trivia DB

[Open Trivia DB](https://opentdb.com/) questions are licensed
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). This adds two
obligations:

- **Attribution.** The Home page credits Open Trivia DB and links the license.
  Keep it while any `opentdb` question is in the active bank.
- **Share-alike.** Clues adapted from these questions (copy-edited by the
  polish step) are derivatives and stay under CC BY-SA 4.0.

`bin/opentdb-fetch.ts` downloads only the site's *verified* questions (about
5,300 of 21,700), one session token per category, respecting the API's rate
limit. `lambda/question-bank/opentdb.ts` then drops true/false questions and
multiple-choice questions that depend on their options ("Which of these…",
"…except", "All of the above"), because the game shows no options. The
remaining questions go through the same labeling, polish verdicts, embedding and
era labels as the other sources.

Sources considered and not used:

- **The Trivia API** is licensed CC BY-NC 4.0 and offers no bulk export on its
  free tier. It stays out until bulk access and terms are confirmed.
- **Jeopardy clue archives** (for example the jwolle1 dataset) reproduce
  broadcast material and are excluded for the same reason as SearchQA.

On 2026-11-27 the upstream TriviaQA page advertised an unfiltered version 1.0
archive (604 MB); the SearchQA dataset card advertised 3.31 GB of raw archives.
The original Quasar host did not resolve during this check. Hugging Face's
dataset server listed cached Quasar-T splits, but a cached copy is not by itself
evidence of rights, a verified source release, or content integrity. At that
point no full source archives had been downloaded or published. Record the actual chosen files,
checksums and reviewed clearance scope before processing; these observations are
not a substitute for the owner's existing attestation.

An exploratory parser check used one TriviaQA repository sample, seven SearchQA
repository test records, and the first 20 records of the cached Quasar-T training
split. All 28 parsed without quarantine. In this small, nonrepresentative sample,
the TriviaQA record had aliases and all seven SearchQA records had category and
value metadata. This is not a stratified sample or an evaluation of factual
accuracy, usable narration context, label quality, cost, or full-release coverage.
The reduced samples were kept in private session storage, not published.

An additional exploratory pass used 40 systematically selected records each
from the cached TriviaQA and Quasar-T training splits and one pinned 9,994-file
SearchQA archive. Ingestion accepted 119 records and quarantined one SearchQA
Final Jeopardy record with no dollar value. This is not a representative random
sample or a reviewed bank. Source records, reduced extracts, checksums and
sampling details are private session artifacts. In one TriviaQA record the
source alias list included an incorrect alternative, so source aliases require
explicit review before they can be used for answer judging. A small,
source-grounded narration exploration found candidate facts but did not
independently review them, establish reuse rights, measure effort or cost, or
validate all parts of their associated clues.

SearchQA source answers can include literal backslash-escaped apostrophes; 176
answers in the examined shard contained them. The adapter removes that escape
for gameplay while the extracted source record remains unchanged. This changes
fingerprints for affected questions, so data extracted before this adapter
change must be re-ingested and re-reviewed rather than reusing old assignments.

The Quasar-T training split also contains literal Unicode escape sequences:
38 clues and 248 answers contained at least one such sequence. The adapter now
decodes printable, non-surrogate `\uXXXX` escapes in clues and answers, while
leaving unrelated escapes, controls, surrogate code units and the raw source
record unchanged. Re-ingestion changed 285 Quasar-T fingerprints and no raw
record digests; no other source fingerprints changed. Recreate samples and
reviews from the new ingest rather than reusing stale fingerprints. Decoding
does not validate the answer: some answers contain explanatory text that may
still make automatic judging unsuitable without explicit review.

The whole SearchQA archive was then reduced and ingested: 9,827 records were
accepted and 167 Final Jeopardy records without values were quarantined. Together
with the 80 other-source pilot records, that makes 9,907 ingested records, not a
reviewed or published bank. The source-value proposal tool described below
produced 7,360 draft assignments across 1,472 categories. Those counts are
coverage potential, not playable or quality-approved content.
An exploratory scan of the draft found 7,359 distinct exact fingerprints
across the 7,360 assignments and no pairs under the current near-duplicate
heuristic. That heuristic does not detect all paraphrases, so this is not a
claim that the source has no near-duplicates.

A random private batch of 20 proposed SearchQA categories contains 100 clues.
An automated format scan found parentheses in five canonical answers, leading
articles in 18, and the word "now" in one clue. These are review hints, not
validated error rates: parentheses and articles may be meaningful, and a
time-dependent clue need not contain that word. Quick Game judging first uses
a lenient deterministic matcher (punctuation, articles, question phrasing,
Jr./Sr. suffixes, parenthetical qualifiers and small typos in longer answers).
Responses it rejects go to a small Bedrock model. Model verdicts are cached in
the question bank table (`ANSWERMATCH#` items): an acceptance is shared by every
clue with the same unambiguous (multi-word or long) answer, while rejections
and short single-word answers are cached for that clue only. Each model call is
also logged as an `ANSWERJUDGE#<date>` item for alias review and evaluation.
Reviewers should still exclude unsuitable clues rather than rely on the model.
None of the sampled assignments has been approved.

Another exploratory check of the seeded source sample found two answer problems.
TriviaQA record `sfq_3401` spells the answer to an Underground Ernie clue
"Gary Linker"; a [cast description](https://en.wikipedia.org/wiki/Underground_Ernie)
identifies Gary Lineker. Quasar-T record `s3q22543` gives "little white" for
the character in "Running Bear"; a [song description](https://en.wikipedia.org/wiki/Running_Bear)
identifies Little White Dove, and the clue also contains a stray leading word.
Neither record is approved or corrected by this observation. Their references
are secondary sources and need appropriate verification before any reviewed
correction, alias, or narration fact is published. This targeted check is
neither an independent evaluation nor an estimate of source-wide error rates.

One category from that batch was selected for an exploratory source check, not
as a representative subsample or independent review. Public reference pages
for [Fahrenheit](https://www.britannica.com/biography/Daniel-Gabriel-Fahrenheit),
[Geiger](https://www.britannica.com/biography/Hans-Geiger),
[Newton](https://www.britannica.com/biography/Isaac-Newton),
[von Braun](https://www.britannica.com/biography/Wernher-von-Braun), and
[Khayyam](https://www.britannica.com/biography/Omar-Khayyam-Persian-poet-and-astronomer)
support parts of their respective clues, but do not by themselves establish
complete accuracy, difficulty, acceptable answer variants, or narration reuse
rights. The source answer for Fahrenheit reverses his given names and requires
review and correction or exclusion before use; otherwise matching accepts the
literal canonical string. The Khayyam clue's reference to a Muslim calendar is
ambiguous or potentially incorrect: the reference describes the Jalali
calendar, whereas the [Islamic religious calendar](https://www.britannica.com/topic/Islamic-calendar)
is lunar. It should not be approved without resolving that distinction. None
of these items was marked reviewed or published. This brief check is not an
independently reviewed narration pilot or an estimate of overall quality.

A separate seeded random sample contains 20 unreviewed accepted records from
each source: TriviaQA (87,622-record population), SearchQA (9,827) and
Quasar-T (37,012). The TriviaQA sample contained 202 source aliases in total;
none were approved. This sample excludes quarantined records, uses one
particular split or shard per source, and says nothing by itself about factual
quality or difficulty. It remains in private session storage.

The pinned TriviaQA unfiltered question-only training split was also downloaded,
checksum-verified and reduced to 87,622 records. Combined ingestion with the
SearchQA shard and Quasar-T pilot accepted 97,489 records and quarantined the
same 167 no-value SearchQA records. On the local Mac the ingestion command took
7.89 seconds and peaked at approximately 1.47 GB resident memory; this is one
local measurement, not a production capacity estimate. The full TriviaQA
training data is still unclassified, not independently reviewed or published.

The pinned converted Quasar-T training split was then processed in four
checksum-verified shards, extracting only question IDs, clues and answers.
Shards were downloaded and removed one at a time; the reduced artifact and
source checksums are retained privately. The combined ingest accepted 134,461
records (87,622 TriviaQA, 37,012 Quasar-T and 9,827 SearchQA), with 167
SearchQA records quarantined. It took 8.34 seconds locally and peaked at about
1.63 GB resident memory. These records remain unclassified or unreviewed and
are not a published question bank. The converted Quasar files are a mirror
snapshot; their checksums do not prove their identity with a particular upstream
release or establish rights.

An exploratory on-device classification pilot used the locally installed
`llama3.2:latest` model on 12 of the small source-sample records. It returned
valid-shaped output in 9.7 seconds including initial loading, but assigned
difficulty 1 to three items and 2 to the other nine. It also placed a backgammon
question under entertainment rather than the available sports-and-games
category. This small, nonrandom experiment has no independent accuracy review
or measured operating cost; it does not support bulk classification or release.
No source records were sent to a remote model service.

For integration exploration only, a local script combined 25 proposed SearchQA
assignments with two other-source candidates and simulated a complete 25-clue
game, including a wrong answer and rebuzz. It reached the ended phase without
publishing or deploying anything. The assignments and reviewer field were
explicitly marked as simulation-only, and this result does not establish clue
quality, real-bank repeat rates, or deployed gameplay.

## Preparation for future narration

Question records have a stable fingerprint, a content revision, and source
references so duplicates can retain provenance and later enrichment can be
targeted to selected questions. SearchQA provenance also retains the original
category, value, round, air date, and show number without copying search snippets.
The optional commentary context type carries
separately versioned facts, source references, verification and rights status;
it is not evidence that any fact or source has been verified.
Newly generated quick games retain the selected question revision alongside
its fingerprint and include both in clue-related public events. The room's
private metadata retains the bank version used at start, independently of
later changes to the active bank; it remains available only until room expiry
and deletion. Consumers can
therefore match enrichment to the version actually played rather than a later
revision. Older experimental sessions may lack the bank version or optional revision; consumers
must not assume it is present or substitute the current version. This supplies
an identifier, not commentary content or a narration service.
For a future host, an incorrect-answer event can precede another player's
attempt. Commentary at that point must not reveal the correct answer or a fact
that gives it away; answer-specific narration should wait for the public
answer-correct or answer-revealed event. A private narrator would need the
room's bank version and the clue's fingerprint and revision to look up
matching context, and must handle missing or expired data rather than
substituting context from a different revision.

Newly generated saved-set questions retain their bank version, fingerprint,
revision and approved aliases. Category updates preserve this origin only
when the slot, clue and answer are unchanged; client-provided origins cannot
create or modify it. A category write is conditional on the last stored
snapshot so a concurrent generation cannot be overwritten by a stale edit.
These fields are private to the set owner and host; player-facing boards and
clues exclude them. Previously generated or manually entered questions have
no origin. Attribution is not a verified commentary fact: a future host must
match the exact version and revision, check any enrichment independently, and
handle missing or expired bank versions. Source references remain in the
bank and private review artifacts, not in the saved-set copy.

An empty saved set can generate an editable five-category, 25-question board
in one operation. The owner revision, active bank clearance and version, all
five category writes and usage records are checked in one transaction. A
nonempty or concurrently modified set is not overwritten. Selection is bounded
to sampled categories and can report a shortage even if other bank categories
could produce a board. Generated questions should be checked before hosting.

The source-specific adapters and local ingestion and curation helpers extract
question records, merge exact duplicates and provenance, and quarantine invalid inputs.
They do not download, archive, or classify a dataset; the helper's clearance
strings are operational checks, not independent proof of rights. A programmatic
publishing helper can stage an immutable curated version with a content manifest
and resume identical retries. Activation is a separate transaction conditioned
on the staged manifest and expected previous active version. An operator command
accepts reviewed, labeled inputs for validation, staging, and activation; source
acquisition, labeling at scale and quality evaluation remain unfinished.
Saved-set generation is connected to an initially empty
private DynamoDB question bank and the set builder. The bank remains unavailable
unless its active metadata declares all three sources cleared and ready; this is
an operational gate, not evidence that rights have actually been cleared.
Answer matching, hostless game rules and transactional session persistence are
connected to an experimental, feature-gated WebSocket path and frontend. They
have passed an isolated synthetic deployed API test described below, but not a
production end-to-end or real-content validation. The repository does not
yet include an automated dataset acquisition or enrichment pipeline, populated bank, or audio. A future
enrichment pilot should assess sample quality, permissions, factual accuracy,
pronunciation, coverage, cost, and processing time before bulk processing. Never
expose an answer or answer-bearing context before the game reveals it.

### Isolated deployment testing

The separate `bin/jeopardy-isolated.ts` CDK app synthesizes
`JeopardyIsolatedTestStack` with generated table and Lambda names and no
Route 53, certificate, CloudFront or frontend bucket. It does not import the
live tables. It outputs the test table names, API endpoints and Cognito client
for a locally served frontend at `http://localhost:5173`. Its account and
region must be verified before use. For example, synthesize and inspect a
non-mutating diff with:

```sh
npx cdk --app 'npx ts-node --prefer-ts-exts bin/jeopardy-isolated.ts' synth JeopardyIsolatedTestStack -c enableQuickGame=true
npx cdk --app 'npx ts-node --prefer-ts-exts bin/jeopardy-isolated.ts' diff JeopardyIsolatedTestStack -c enableQuickGame=true --no-change-set
```

The isolated app is not a production deployment: enabling quick games makes
its API endpoints publicly reachable, incurs AWS charges, and requires the
same abuse precautions as any exposed service. Use synthetic data only for
initial testing. Tables and the user pool use the same retention policies as
the production construct, so retained resources need deliberate, verified
cleanup after testing; do not delete any live resources. Never apply the
`isolatedTest` property to the existing production stack: it would replace or
remove resources. The construct refuses isolated mode under any stack name
other than `JeopardyIsolatedTestStack`.

On 2026-11-27 the isolated stack was deployed in `us-east-1` and populated
with 25 synthetic questions only. Two automated two-player games completed
all 25 clues through the HTTP and WebSocket APIs, including an incorrect answer,
rebuzz, player reconnect, start retry, pre-reveal answer checks and ordered
event synchronization. A separate synthetic game verified that an unattended
clue expired through the stream-to-SQS deadline path; one observation was
approximately 1 second after the deadline, not a latency guarantee. The first
deployed run exposed DynamoDB's reserved `ttl` keyword in transaction
conditions; those expressions were corrected and the tests then passed.
A local browser connected to the isolated APIs also created and joined a room
in separate tabs, started a board, and exercised a timeout and a correctly
answered clue. This is a limited browser smoke test, not a full browser game,
real-content, production concurrency, operational recovery or abuse test.
After testing, the isolated stack's quick-game flag was disabled and the room
creation endpoint returned 404. The isolated stack and its synthetic bank
remain in the account and can incur charges; they are separate from the live
stack and contain no real dataset questions.

With quick games still disabled, a later direct Lambda invocation against the
isolated synthetic bank exercised saved-set creation, complete category
generation and filling empty slots. It verified that partial manual questions
remain untouched, generated questions retain bank origin, client-supplied
origin is ignored, edits invalidate changed origin, and stale category edits
are rejected. Test sets and user-specific usage entries were removed; synthetic
global usage timestamps were left updated. This does not test authenticated
HTTP access or establish real-bank quality or production readiness.

Room and lobby helpers atomically reserve a code, register player
capability digests, and bind lobby connections using player capabilities. Each
binding change increments the lobby revision atomically; the display-authorized
snapshot derives participants from those records, not from a client-supplied
player list. Stale disconnects cannot remove a newer binding. The legacy
hosted-game WebSocket path rejects quick rooms. Active-game presence helpers
atomically update the private session and player binding, including any timeout,
events and exposure writes, with a session-revision condition. A replaced
connection cannot act: actions derive the player from the connection record and
check the current binding inside the same transaction. Quick
start combines participant history and the bank into a private board and start
events, checking the lobby revision and active bank version in the commit. A
display-authorized start retry reads the committed game and initial events
instead of generating a second board. This helper returns private session state;
network handlers must serialize its public view rather than send it directly.
Event IDs include a randomly generated stream ID that remains stable throughout
the game, so room-code reuse does not collide with earlier games. Treat event IDs
as opaque and deduplicate replayed events by ID. Experimental sessions created
before stream IDs were introduced must expire or be recreated before use.
The start stores browser-history digests only in private room state; events and
public game state must not include them. Player-action and deadline helpers
write participant and global exposure history atomically with clue presentation
and events. Their conditional timestamp updates reject stale concurrent writes
instead of moving recency backwards. Player actions, active presence changes,
deadline processing, and start reload and retry up to three times only for explicitly
canceled conditional or transaction conflicts; uncertain failures are returned
rather than retried.
The infrastructure now defines a server-side deadline path: changes to an
active quick-game revision are read from the games-table DynamoDB stream and
enqueue an SQS message containing only room code, room expiry, revision and
deadline. Delays round up to whole seconds; the worker conditionally advances
only the matching current revision and deadline. Duplicate and stale messages
are harmless, including messages from an expired room code. Subsequent
transitions produce new stream records. SQS and stream failures have separate
dead-letter queues and CloudWatch alarms, but the alarms have no notification
actions configured. Stream images contain private game state and must be
treated accordingly; neither stream handler logs images. SQS and stream
delivery may be late, so the displayed deadline is not a guarantee of
instantaneous transition. The isolated synthetic timeout test above exercises
one deployed deadline, not production-scale reliability. Operational monitoring, alarm notifications and
failure recovery must be established before release.

The CDK context flag `enableQuickGame` defaults to off in the construct and is
set to `true` in `cdk.json`, so production deploys enable quick games; pass
`-c enableQuickGame=false` to disable them. The deployed frontend reads the flag
from the stack-generated `config.json`; `VITE_QUICK_GAME_ENABLED` only applies to
local development. The CDK flag accepts the boolean value or the CLI context
string `true`.

Quick games share the hosted game's setup and join flow. "Start Quick Game" on
the home page opens the same game-settings card (answer, buzz and steal timers,
wrong-answer penalty; timers cannot be disabled because there is no host to
advance play). Continuing creates the room with those settings and opens
`/tv?room=CODE` in the same tab, which shows the lobby and later the board.
Saved boards also offer **Host for me** in My Sets, alongside manual **Host**.
This opens `/sets/:setId/host-for-me` with the same automatic-game settings.
The authenticated `POST /sets/{setId}/host-for-me` endpoint checks ownership
and snapshots 1–6 complete categories, with all five dollar-value clues and
answers per category. A transaction checks the set's category revision before
reserving the room; concurrent edits require a refresh and retry. Later edits
or deletion of the original set do not change the room's snapshot.
Saved games reuse Quick Game's TV/player flow, automatic answer checking,
scoring, reconnects, and deadlines. They end after every saved question has
been played, rather than assuming 25 questions. They do not generate replacement
questions, query the question bank, or write bank usage history for saved clues.
Only the owner needs to sign in to create the room; the owner can then join
on a phone like any other player. The existing quick-game feature flag also
gates this option. No new storage tables or workers are required.
Players join from the home page's normal Join Game; the client tries the quick
join route first and falls back to the hosted flow when the server answers 404
for a non-quick room. The TV display's capability lives in that tab's session
storage, so the TV must stay in the tab that ran setup. The pick window stays at
30 seconds. With quick games enabled,
anonymous HTTP routes create rooms and register players, and WebSocket connections
use capabilities to synchronize a public lobby or game state. Browsers currently
poll for synchronization every 1.5 seconds; production connection load, message
throttling, reconnect behavior, event delivery and complete games still need
deployed end-to-end and abuse testing.
The client rejects event-page gaps and hides answer notices while replay is
behind the newest observed event sequence, so older pages cannot display a
stale answer alongside a newer clue. Replayed pages remain ordered and
deduplicated locally; this is not a substitute for deployed delivery testing.
Capabilities are sensitive and are sent in
WebSocket query parameters; do not log connection URLs or message bodies. The
browser stores room capabilities in session storage and a history identity in
local storage; clearing storage can prevent resuming a game. A matching player
registration retry can return an existing participant after start but cannot add
a player to an active game. Expired player records from an earlier use of a
room code are ignored, and expired event records may be replaced during the
new game's transaction. Unexpired foreign records are rejected; reads verify
event expiry matches the current room. This accounts for asynchronous DynamoDB
TTL deletion, but has not been tested against a deployed table.

Preparation probes at most 20 randomly
chosen categories, prioritizing distinct displayed names before additional
instances of the same name. A shortage can still reflect the probe limit rather
than the entire bank. Up to four categories are read concurrently; candidate and usage
reads within each category remain bounded. This reduces sequential latency but
does not guarantee generation finishes within the gateway timeout or establish
acceptable DynamoDB load. Measure both with a populated bank before release.
The experimental full-board selector checks question uniqueness across category
combinations and does not place duplicate displayed category names on a board
(ignoring case, Unicode compatibility differences and whitespace). Categories
with the same name remain separate candidates so another instance can be tried
when its questions fit better. Saved-set category generation also avoids names
already present in the set. New-category generation probes up to 20 randomly
chosen categories, four at a time, stopping when an unseen category is found;
otherwise it selects the fewest repeated questions among those probed. A
shortage or repeat can still reflect the probe limit, and its latency and read
cost require measurement with a populated bank. Filling an existing category refuses a zero-token
match rather than saving completely unrelated clues. Common connecting words
alone do not count as a match, although exact token matches are preserved.
Nonzero token similarity
is only a heuristic, not evidence of relevance; weak matches are indicated to
the user and generated clues remain editable. For filling existing categories,
up to eight randomly chosen bank instances with the same normalized matched
name contribute candidates, read with concurrency limited to four. Recency
and uniqueness apply across this sample, but other instances may have unseen
questions. The selector has a 10,000-node
search limit; exhausting that limit is an
explicit error, not proof that no board exists. It first searches the sampled
candidates for a complete board without participant-history repeats, then
permits repeats only if no such board exists within that sample. Slot selection
likewise checks for an entirely unseen assignment before relaxing history. If
repeats are unavoidable, the board search prioritizes categories by their
individual minimum repeat count, preserving randomized order for ties. It
minimizes repeats within the chosen slots and then prefers older usage, but
does not minimize repeats across all possible category combinations. Random-window
and category-probe limits mean unseen questions elsewhere in the bank can be
missed. Candidate search and usage history need real-bank evaluation.
Catalog and candidate reads use consistent reads from the base table. Candidate
windows contain at most 30 questions per category/value, including pages split
by DynamoDB's response-size limit and a wrap around the random pivot. Usage
batch reads retry unprocessed keys with bounded jittered backoff and fail
explicitly if they remain unprocessed.

An exploratory local simulation on the unreviewed SearchQA draft used 1,472
category instances and 7,360 assignments. One simulated participant played
50 complete 25-question boards, with each selected question immediately
recorded as seen: none of the 1,250 selections repeated. In-memory board
preparation measured a median of 1.64 ms and p95 of 3.32 ms in that run.
This is not a representative repeat-rate guarantee or a deployed performance
measurement: categories had only one candidate per value, all history was
local, the selection was random, and the timing excluded data preparation,
DynamoDB, network, concurrency and gameplay. The draft is not quality-approved
and no source material was published.

A feature-gated HTTP handler implements room reservation and player registration.
It limits attempts per gateway-reported source address to 10 room requests and
40 joins per minute, with atomic conditional counters. The stored SHA-256
address digest is pseudonymous, not anonymous, and counters have a short TTL;
DynamoDB expiry is asynchronous. This fixed-window limit is not a substitute
for edge protection against distributed abuse. Verify address attribution behind
CloudFront and configure appropriate edge throttling before exposing it; multiple
users could otherwise share an edge address or direct API access could bypass
edge controls. Requests and capabilities must not be logged.

## Serving table contract

> **Superseded.** Generation now serves from the versioned S3 topic index
> described in [topic-bank.md](./topic-bank.md). The catalog contract below is
> kept for historical context only.

The generation handler reads active metadata at `BANK` / `ACTIVE`, requiring
`status: "ready"`, a version without `#`, and `clearedSources` containing all
three source identifiers. Catalog entries have partition key
`CATALOG#<version>` and each stores `id`, `name`, and `slug`. Candidate rows use
partition key `CATEGORY#<version>#<category-id>#VALUE#<100..500>` and sort key
`QUESTION#<64-character question fingerprint>`, with a `question` field matching
the normalized record type. User and global usage items share partition key
`QUESTION#<fingerprint>` with sort keys `USER#<user-sub>` and `GLOBAL`.
The handler queries bounded random windows of each requested value and records
usage atomically when generated content is saved. The serving design still
requires an authorized publishing pipeline, dataset quality review, real-bank
coverage and cost testing, and operational procedures before activation.
Quick-game browser history expires 90 days after each exposure; retrieval
ignores expired records even if DynamoDB has not deleted them yet. Global usage
records do not expire. This TTL does not apply to saved-set user history.
Category writes increment a set-wide revision; generation checks the revision
it read before saving, so an intervening edit to any category causes a conflict
instead of saving a result based on a stale duplicate check. The set editor also
submits its category snapshot when saving an edited question.

## Reviewed-input operator workflow

The project owner has chosen sampling and automated preparation rather than
independent review of every question. That is a quality trade-off: individually
unverified questions must not be described as human-reviewed. The separate
machine-prepared workflow below preserves that distinction; do not populate
`reviewedBy` with a human name or claim individual review.

### Local source extraction

`npm run question-bank -- ingest MANIFEST OUTPUT` reads approved local source
files and writes an exclusive, private JSON artifact. The manifest contains
`version`, three `clearances` (same fields as below), and a `files` array. Each
file specifies `dataset`, exact `version`, stable logical `name`, local `path`,
lowercase SHA-256 `sha256` of the exact source file, and `format`:

- `triviaqa-json`: one TriviaQA JSON document with a `Data` array.
- `searchqa-json`: one SearchQA question JSON document per file. The stable,
  unique logical file name is the source record ID; preserve it across runs.
- `quasar-t-jsonl-gz`: gzip-compressed JSON Lines of question records. If a
  release uses Python literals rather than JSON, convert it using a safe parser
  in an audited separate step; never evaluate dataset contents as code. Hash and
  record the exact converted artifact and its source/version in the clearance.

Relative paths are resolved against the manifest directory. Hashes are checked
before and after reading, and duplicate source IDs abort the run. Only fields
needed for question parsing and SearchQA's original metadata are retained;
snippets, evidence and contexts are not copied. Malformed individual records
are listed in `rejected` by source file and record position without their text;
malformed files, duplicate IDs and checksum failures abort the whole command.
Keep the manifest, original files, and output private and access-controlled.
The CLI streams extracted records to a mode-0600 temporary file in the output
directory, then links the finished file to the requested output without
overwriting an existing file after all source checks pass. An interrupted
process can leave a private `.OUTPUT.UUID.tmp` file; inspect and remove that
specific file before retrying. The output directory must support hard links.
TriviaQA JSON is still loaded as a complete document, source identities and
rejections remain in memory, and proposal and assembly commands still load
their full artifacts. Benchmark the intended release and split inputs if needed.
On the 134,461-record local pilot, streamed ingestion peaked at 727,367,680
bytes RSS and took 11.99 seconds while other tests were running; the previous
normalized run peaked at 1,563,983,872 bytes and took 14.74 seconds. Both
produced identical parsed artifacts and byte-identical SearchQA proposals.
These are local observations, not production capacity or cost estimates.
The importer does not download files or retain an immutable raw archive.

For an extracted SearchQA directory, `npm run question-bank -- scan-searchqa
DIRECTORY VERSION OUTPUT` creates a JSON array of file entries with stable
relative names and checksums, without reading or retaining snippets in the
output. Put the output alongside the eventual manifest so the generated paths
resolve relative to that manifest, and incorporate its entries into `files`.
The scan ignores non-JSON files and refuses symbolic links. Hashing large
archives of individual files can take substantial time and I/O.

`npm run question-bank -- propose-searchqa MANIFEST INGESTED OUTPUT` creates a
private review draft from intact SearchQA source groups with exactly five
distinct questions and the expected five source dollar values for a historical
Jeopardy or Double Jeopardy round. It maps their rank to 100–500 and identifies
each group by source version, show, date, round and original category. Clues and
answers are included as read-only previews in the private draft to support review;
assembly rejects edited previews. The mappings are
proposals, not evidence that the category is broadly meaningful, the difficulty
is suitable, the source wager was a standard clue value, or the clue is factually
correct and self-contained. Reviewers must correct or remove unsuitable
assignments and supply `reviewedBy`; an untouched draft cannot be assembled.
The tool does not classify TriviaQA or Quasar-T and does not complete a bank.

`npm run question-bank -- screen-searchqa MANIFEST INGESTED OUTPUT` applies a
versioned, deterministic format screen to those proposals. It excludes an
entire five-clue category when any clue explicitly references certain missing
media or category instructions, or when an answer has selected formats that
can be problematic for exact matching. The private output contains the proposal
digest, excluded record IDs and reasons, and the remaining unreviewed
assignments; it does not change `reviewedBy` or add aliases. The checks are
heuristics, can flag valid material, and miss other dependencies, errors,
unusual phrasing, and valid answer variants. Passing is not evidence of
correctness, category relevance, calibrated difficulty, or publishability.

On the pilot shard, 582 of 1,472 proposed categories survived the original v1 screen
(2,910 assignments). Among flagged clues, 1,668 had answer-format flags, 148
had external-media flags and seven had explicit category-context flags; a
clue may have multiple flags. A reproducible exploratory inspection of eight
surviving categories still found time-sensitive clues and answers potentially
awkward for strict matching. These counts describe the screen, not an accuracy
estimate.

The same seeded 60-record source sample was also run through a local
`llama3.2` 3B model using schema-constrained output. A prompt change altered
the number marked self-contained from zero to 52, and the latter run accepted
at least two SearchQA clues referring to missing visual context as well as a
Quasar-T answer with a likely misspelling. This is not a quality evaluation,
but it is enough to rule out treating this model's labels as verified truth
or scaling this particular prompt directly into a production bank.

`npm run question-bank -- sample-searchqa MANIFEST INGESTED COUNT OUTPUT [SEED]`
randomly samples complete proposed categories for a manageable private review
batch. The output records the seed, proposal digest and category population
size, and includes all five assignments for each sampled category. The sample
is uniform over proposed category instances, not over all source records or
all datasets; exclusions and within-show correlations limit conclusions.
It is not approval or a release-quality evaluation, and an untouched sample
still cannot be assembled. Supply the recorded 64-character hexadecimal seed
with the same manifest and ingestion to reproduce a batch.

`npm run question-bank -- sample-sources MANIFEST INGESTED PER_SOURCE OUTPUT
[SEED]` creates a private, unreviewed sample of accepted records from each of
the three sources, before category or difficulty assignment. It validates
record digests, source identity and fingerprints, then ranks records using a
random seed; all source aliases are previews, not approved answers. The sample
records population counts and an order-sensitive population digest; rerun with
the same input artifact and seed to reproduce it. This is a per-source sample,
not a per-category or difficulty sample, and it excludes quarantined records.
Its CLI currently loads the complete ingestion artifact into memory; the
134,461-record local pilot took 4.84 seconds and peaked at about 900 MB RSS
while tests were running. It creates no review decisions and cannot be
published without the separate review workflow.

Humans review the extracted records and create a review JSON with `categories`
and `assignments`. Each assignment contains `dataset`, `version`, `recordId`,
`fingerprint`, and `recordDigest` copied from an extracted record, plus the
reviewed `categoryId`, dollar `value` (100–500), and `reviewedBy`. No category
or difficulty labels are inferred.

If a record has source-provided aliases, the assignment must include
`approvedAliases`, an explicit array containing only distinct source aliases
that were checked for correctness; use `[]` to approve none. The extracted
artifact retains the original aliases for later review, but only approved
aliases reach gameplay. Even plausible source aliases can be incorrect, so do
not bulk-approve them without review. The same requirement applies to direct
reviewed-input publication.

For a correct alternate response not provided by the source, a reviewer may
add `reviewedAliases` to an assignment: an array of objects containing
`answer`, `evidence` (a source reference or review rationale), and `reviewedBy`.
Each must be nonempty and each alternate answer distinct under the same
normalization used by judging. The reviewer must verify that the alternate is
unambiguously correct for that clue; the tool validates the record, not the
truth of the evidence. Source aliases still require separate explicit
approval. The private reviewed input retains the evidence and reviewer, while
the published question contains only the approved answers. Preserve the private
review artifacts for audit. Adding or removing aliases changes the content
revision, not the clue-and-answer fingerprint.

When a source clue or canonical answer is wrong, a reviewer may supply a
`correction` object with `clue` and/or `answer`, plus nonempty `evidence` and
`reviewedBy`. The original source record and preview remain bound to the review;
do not edit the preview to specify a correction. Corrections are not verified
automatically. Review all accepted aliases against the corrected clue and
answer; the old canonical answer is not automatically accepted. The curated
question retains the original source reference but uses the corrected text.
Changing clue or answer changes its revision and can change its fingerprint
(fingerprints normalize case, Unicode and whitespace). If the fingerprint
changes, fingerprint-keyed usage history does not carry over; commentary tied
to the prior revision must also be revalidated.
Retain the private assembled reviewed input for the correction evidence,
original source fingerprint, record digest and audit trail.

Then run:

```sh
npm run question-bank -- assemble MANIFEST INGESTED REVIEW REVIEWED_INPUT
```

Only explicitly assigned records are included; others remain unreviewed and are
not published. The command binds assignments to record content and the source
manifest, rejects changed records and duplicated assignments, and produces the
reviewed input described below. Keep the review and ingestion artifacts for
audit: publication stores source provenance, not individual review decisions.
Validation reports possible near-duplicates with the same normalized answer and
at least 0.8 bigram Jaccard similarity for clues of at least four words. It
blocks staging until flagged pairs are removed from the reviewed input; it does
not automatically merge or decide whether they are true duplicates. This
conservative heuristic has false positives and misses other paraphrases and
answer variants. It fails explicitly after one million candidate comparisons;
review and adjust the dataset before retrying. It does not prove factual
accuracy, category relevance, difficulty calibration, or statistical quality.
Review those separately before activation.

### Machine-prepared pilot

The owner permits automated preparation. `propose-machine MANIFEST INGESTED
SAMPLE CLASSIFICATIONS OUTPUT` combines format-screened SearchQA category
proposals with locally classified TriviaQA and Quasar-T records from a
reproducible `sample-sources` artifact. Classification must contain the sample
digest, model name and SHA-256 model digest, and exactly one result per sampled
TriviaQA and Quasar-T record, bound to its fingerprint and record digest. Each
result supplies category, difficulty from 1 to 5 or null, `selfContained`,
and `answerUsable`. A second local embedding model selects its closest broad
category; disagreements, `Other`, uncertain, format-flagged and rejected
results are excluded. The v7 proposal also excludes embedding results whose
top category's cosine similarity is less than 0.05 above the runner-up. This
exploratory threshold was chosen after sampled weak category matches showed
small margins; it is not calibrated and can exclude good questions or retain
bad ones. Both model digests and the margin threshold are retained. Agreement is only a
screening signal, not verification of the answer or proof of category fit.
Unapproved source aliases are not used. At curation, machine-prepared inputs
receive limited deterministic numeric variants: digits 0–10 map to number
words, and number words or `none` map to digits only for clues beginning
with “how many.” For such count clues, `none` and zero are equivalent.
Period-separated initialisms such as `D.C.` also accept the unpunctuated
initials; an answer ending in a single period also accepts its unpunctuated
form. These
variants affect the revision, not the clue/answer fingerprint. They do not
apply to human-reviewed inputs and do not solve names, abbreviations, units,
or other acceptable-answer variants.
Format screen v8 also excludes quoted answers, long free-form answers, and
long acronym expansions, which are particularly difficult to judge fairly
using exact matching, plus some additional time-sensitive wording, explicit
point-per-item prompts, dash-based puzzle fragments, and some image-dependent
character identification prompts. It also flags some Clue Crew stage
directions, year-and-title or list-only clues that appear to depend on
category context, and sentence-shaped canonical answers beginning with a
pronoun. These checks are conservative and incomplete; they can reject
usable material. These
conservative exclusions can reject usable clues.

For a local pilot, run `python3 bin/classify-question-sample.py SAMPLE
CLASSIFICATIONS` after starting Ollama locally with `llama3.2:latest` installed.
The script sends source material only to `127.0.0.1`, checks the installed model
digest before and after the batch, and writes a private output without
overwriting an existing file. It fails on invalid responses rather than
silently assigning labels. The entire batch is held in memory and output is
written at the end, so interruptions require restarting the batch. The
classifier's labels are not fact checks and the model has already shown
errors on the sampled records.
Then run `python3 bin/verify-question-categories.py SAMPLE CLASSIFICATIONS
VERIFIED_CLASSIFICATIONS` with `nomic-embed-text:latest` installed locally, and
pass `VERIFIED_CLASSIFICATIONS` to `propose-machine`. The steps check source
identities and their respective local model digests and keep the nearest category for each
record and its margin above the runner-up. Existing v6 verifier output lacks
the margin and must be regenerated with the same classification sample before
proposing v7. Embedding requests are sent in bounded batches to the local model.
Even when both models agree, they can be wrong.

#### Experimental offline evidence assessment

`python3 bin/check-question-evidence.py INPUT OUTPUT` is an experimental
local-only assessment, not an automated fact checker or a publication gate.
The input is a private JSON object with `version: 1` and an `items` array.
Each item has the question's `questionId`, `revision`, `category`, `clue`,
`answer`, and one to five `sources` containing unique `id`, HTTPS `url`, and
locally supplied `text`. The input must be assembled from sources whose use is
authorized; this tool does not retrieve sources, verify their identity, assess
their independence, or grant rights to reuse them. Evidence is limited to
12,000 characters per item and is sent only to the local Ollama server.
The complete input and output are private artifacts; the output contains
source quotations and must not automatically be published or used for host
dialogue. The tool refuses to overwrite an existing output.

The output binds each result to the question revision, a digest of its complete
input, the assessor and local-client script digests, and the local model digest.
Both scripts and the model are checked for changes during the batch. The model sees
source IDs and text, not the source URLs; URLs remain in the private input.
The default `quote` mode rejects citations that do not exactly
match supplied text, and downgrades a supported verdict to uncertain if its
quote does not contain the canonical answer or repeats the entire clue. These
conservative rules can reject
valid paraphrases and do not establish that a matching quote supports the
clue. An optional `--citation-mode excerpt` instead asks the model to select a
pre-numbered excerpt of up to 600 characters, and the code copies that excerpt
verbatim. The result records the mode; the excerpt is not a precise quotation
chosen by the model, may break a sentence, and may contain unrelated material.
In a three-case synthetic test the local model claimed that unrelated
evidence supported an answer; the literal-answer check caught that particular
error. The model may still endorse incorrect or copied evidence, misunderstand
time-dependent claims, or follow malicious text. Neither a supported verdict
nor a source URL is approval or factual verification. Inputs are held in
memory and written only after all assessments complete, so use small batches.
Invalid model responses are logged and recorded as `invalid`, never accepted;
network, input and model-digest failures abort the batch. This prototype is not wired to
staging or activation, and no representative grounded evaluation has been
completed. The reduced ingested records do not contain independent evidence;
SearchQA's archived snippets can be irrelevant or reproduce the clue itself.
For local exploration only, `python3 bin/extract-searchqa-evidence.py SAMPLE
ARCHIVE OUTPUT` extracts HTTPS snippets for SearchQA items in an existing
evaluation sample from the local archive. It checks sampled question
fingerprints and revisions against content, compares the archived clue and
answer, bounds extraction, rejects duplicate archive names, and prints sample
and archive SHA-256 digests and skipped counts. It does not check the archive
hash against an external release, fetch or authenticate the linked pages,
establish rights, or prove snippets are independent. Treat both output and
assessment as private, unverified material, not content for publication.
In an exploratory batch using 20 SearchQA items from the previously inspected
v8 sample, 14 assessments contained invalid citations, three were uncertain,
two were labeled supported and one was labeled contradicted. The apparent
contradiction was not established by its cited snippet, and at least one
supported passage closely reproduced the source clue. These outcomes do not
measure accuracy or justify use as a release filter; they show that archived
snippets and this model are inadequate as an automatic fact-checking pipeline.
Running excerpt mode on the same 20-item sample produced nine supported,
one contradicted, ten uncertain, and no invalid citations. This is not a
quality improvement claim: among the supported outcomes, one excerpt
described a church title in 1899 while the clue claimed canonization that
year, and another gave a different number in a quotation. The contradicted
outcome again cited an unrelated person. Correctly copying a selected excerpt
does not establish that the model understood it; this mode is likewise not a
publication filter. The sample was selected before the experiment, had
already been inspected, and is too small to estimate production accuracy.
In an exploratory three-question check against short reference excerpts, the
model accepted a quote that named a river in Africa but did not identify which
river, labeled a contradicted count inconsistently across prompt revisions,
and downgraded a valid mountain answer because the quote omitted the word
"mount." A four-case fictional check also exposed an unsupported contradiction
before the prompt was revised. These tiny, hand-selected tests are not an
accuracy estimate; they show why even exact quotations and a literal-answer
check do not provide a dependable release criterion.

The machine category names are broad. Within each one, the model's difficulty
estimates are sorted and divided into five equal-sized value bands; the
resulting dollar values are relative estimates, not calibrated player
difficulty. Ties are broken by fingerprint, so the five values can differ
even when the model gave them the same difficulty estimate. SearchQA uses
its proposed source-value order instead. The generated artifact retains the
model and method and the category counts. This procedure does not verify facts,
ensure clues are self-contained, detect all near-duplicates or guarantee good
categories; test an independent sample and gameplay before any activation.

`assemble-machine MANIFEST INGESTED PROPOSALS OUTPUT` validates source
identities and original record digests, rejects corrections and reviewed
aliases in machine assignments, and produces a private input marked
`preparation: "machine"`. The individual assignments retain `preparedBy`.
`validate`, `stage`, and `activate` support that marker; staging and activation
include it in the immutable publication manifest and active bank marker.
Preserve the proposal, classification, sample, and assembled input privately:
the live question records are not a full decision audit. The machine-prepared
path does not weaken source clearance or structural publication validation.
It is a pilot, not automatic production activation.

An initial private pipeline check assembled 2,928 assignments from the three
sources and passed structural validation with no reported near-duplicates.
Its TriviaQA and Quasar-T contributions came from the earlier 20-per-source
sample and are therefore not representative. A 27-item source/value sample
from this candidate exposed poor model category assignments (including a
tennis question under Entertainment), awkward exact-match answers and a
time-dependent clue. This sampling was not independent of prompt exploration
and does not measure source-wide accuracy. It demonstrates that structural
validation alone is insufficient and that release sampling and further
screening are necessary.

A subsequent machine-prepared pilot cross-checked 600 classified TriviaQA and
Quasar-T records with local embeddings and applied format screen v3. It
assembled 3,077 assignments (2,850 SearchQA, 123 TriviaQA and 104 Quasar-T)
in 576 categories and passed structural validation. An in-memory test generated
50 complete boards with no exact fingerprint repeats across 1,250 selections.
This is not a deployed latency, concurrency, or repeat-rate guarantee.
A fresh 60-item source/value sample still exposed inappropriate broad
categories and exact-answer problems, such as a question whose answer is
`none` when a player could reasonably enter `0`. The narrow numeric variants
above were added afterward; other answer variants remain unresolved.
No automatic fact-checking, calibrated difficulty, or human-independent
accuracy evaluation was performed.
After v5 screening, a new private pilot contains 3,031 assignments (2,810
SearchQA, 119 TriviaQA and 102 Quasar-T) in 568 categories and passed
structural and near-duplicate validation. A local in-memory simulation generated
50 complete boards without exact repeats across 1,250 selections; it does not
measure deployed latency or concurrent behavior. A new 60-item source/value sample
still included category-dependent fragments, typos and answers with plausible
unrecognized variants. These findings remain a release-quality concern;
sampling is not proof of factual accuracy or acceptable gameplay.
An expanded local run classified 2,000 TriviaQA and Quasar-T records from a
seeded 1,000-per-source sample and cross-checked their categories in batches.
After v6 screening and 13 documented, targeted exclusions, the private pilot
contains 3,515 assignments in 566 categories (2,800 SearchQA, 394 TriviaQA,
321 Quasar-T) and passes structural and near-duplicate validation. A subsequent
60-item sample still contained a missing-image clue, an incorrect answer
spelling, unsuitable category assignments, and adult subject matter. The
pilot has not been activated, and those sampled defects demonstrate that
model agreement and these screens are insufficient to establish its fitness
for an unattended game. The sample is exploratory, not a population-wide
error estimate.
The specific defects identified in that sample were then excluded, bringing
the private draft to 3,510 assignments in 566 categories (2,800 SearchQA,
392 TriviaQA, 318 Quasar-T); structural validation passed again. A local
in-memory run generated 50 complete boards with no exact repeats in 1,250
selections; this does not measure live concurrency or performance. Removing
known defects does not establish that the remaining questions are safe,
accurate, age-appropriate or well matched to their categories.
The experimental v7 margin screen yielded 2,961 assignments in 564 categories
(2,800 SearchQA, 82 TriviaQA and 79 Quasar-T) after the targeted exclusions.
Structural and near-duplicate validation passed, but an exploratory 60-question
source/value sample still contained questionable clues, awkward answers and
weak category matches. The margin is not a factual or suitability check; this
draft is not ready for unattended production use.
With the same classified sample, v8 screening and the previously documented
targeted exclusions produced a private draft of 2,808 assignments in 534
categories; structural and near-duplicate validation passed. A new
60-question source/value sample still exposed incorrect or stale answers,
name misspellings, category mismatches and dependent fragments. For example,
some clues relied on puzzle-category context, and an answer to a geographic
count did not match present-day borders. The sample can overlap earlier
samples and is not an independent estimate of population quality. Seven
identified sample defects were then excluded, including whole SearchQA
categories where necessary, leaving 2,789 assignments in 531 categories;
structural and near-duplicate validation passed again. Excluding known defects
does not validate the rest of the draft, which must not be staged or
activated as a playable bank. A local in-memory simulation generated 50
complete boards with no exact repeats in 1,250 selections; it is not a
deployed concurrency or latency test.
Another 60-item source/value sample of the excluded draft still contained an
incorrectly spelled canonical answer and a questionable superlative, along
with malformed or category-dependent clues. The sample overlaps prior samples;
it is not a new independent accuracy estimate. No sampled or unsampled
question should be considered fact-checked because it passed these screens.
The pilot contains the owner's general attestation, explicitly marked as
pilot-only, rather than a version-specific release clearance. It has not been
staged or activated.

### Bedrock defect screening (experimental)

`bin/screen-questions-bedrock.py` sends only each clue, answer, up to five
aliases and, for SearchQA, the original category to a Bedrock model through a
US regional inference profile. It returns advisory flags (`time_sensitive`,
`answer_suspect`, `category_dependent`, `missing_media`, `ambiguous`,
`self_answering`, `offensive`, `uncertain`). Any flag or invalid response
removes the question; a clean result is not fact verification. Requires
`boto3` and Bedrock model access.

```sh
python bin/screen-questions-bedrock.py ingested.json results.json \
  --controls known-defects.json --per-source 64 \
  --model us.anthropic.claude-haiku-4-5-20251001-v1:0 --input-price 1.10 --output-price 5.50
```

A 199-question calibration (64 random per source plus seven known defects)
with Haiku 4.5 cost $0.041, used 14,975 input and 4,533 output tokens and took
24 seconds. It caught all seven controls and kept 119 of 192 random questions.
In an assistant (not independent human) inspection, roughly 30 of 73 removals
were unnecessary (notably lowercase answers and dated facts flagged as
time-sensitive) and about seven kept questions still had defects (wrong or
misspelled answers, list answers, an ambiguous "third Star Wars movie"). Claude
Haiku 5.5 was not yet enabled for the test account.

### Stratified review and narration pilot

For an independently reviewed pilot, run:

```sh
npm run question-bank -- sample REVIEWED_INPUT PER_STRATUM SAMPLE
npm run question-bank -- sample REVIEWED_INPUT PER_STRATUM SAMPLE source-value
npm run question-bank -- evaluate REVIEWED_INPUT SAMPLE REVIEW REPORT
```

`sample` uses a cryptographically random seed and selects up to `PER_STRATUM`
assignments for each dataset, category and dollar-value combination. The
private sample includes the question, answer variants and source references.
The optional `source-value` mode instead samples within each dataset and dollar
value across all categories, producing a manageable sample when individual
categories each contain very few questions. Its report aggregates at that
level and does not provide category-level quality estimates; rare categories
may not appear. The default continues to stratify by source, category and value.
Exact duplicates with provenance from multiple datasets occur in each relevant
source stratum; review results are therefore not independent across those
strata. The seed and digest permit deterministic reconstruction against the
same reviewed input. A stratum with fewer available questions is fully sampled;
empty strata are not invented. Neither the sampling rate nor a small sample
establishes release readiness.

The review JSON contains `sampleDigest` and an `items` array with exactly one
entry for each sample key: `key`, `reviewer`, boolean `accurate`,
`categoryRelevant` and `difficultySuitable`, `narrationContext` (`verified`,
`unavailable` or `inaccurate`), and nonnegative numeric `seconds` and `cost`.
Use one consistent currency per review and document it externally. For verified
or inaccurate narration, include `narrationFact` and `narrationSource`; the
reviewer must actually check the fact and the rights to use its source. These
fields are not automatically verified or published as narration context.
For a gameplay-quality assessment, also supply boolean `selfContained` and
`answerUsable` on every item. The report then includes their separate
per-stratum intervals and a `playable` interval for the joint condition
`accurate && categoryRelevant && selfContained && answerUsable`. An answer
is usable only when its canonical form and accepted variants permit reasonable
responses without accepting incorrect ones. Omitting both fields preserves
legacy reports but does not produce a playable estimate; partially supplying
them is rejected.

The command refuses incomplete, duplicate, or changed reviews and writes counts,
per-stratum proportions and 95% Wilson intervals, plus time and cost. It does
not aggregate unequally sampled strata into a misleading global percentage,
apply a pass threshold, or replace a human decision. Record sample design,
thresholds, reviewer independence, rights and release sign-off separately; small
counts produce wide uncertainty. This tooling has only been exercised on
synthetic data, not a completed narration pilot.
For illustration, 73 independent successes out of 73 gives a Wilson 95%
lower bound above 95% for one stratum, whereas 72 do not. This is not a
universal release rule: stratification, finite populations, overlapping
sources, simultaneous comparisons, selection bias and representativeness all
matter. Difficulty is reported separately rather than silently included in
the playable measure. No quality threshold is an automatic publication gate.

### Publication

The operator command reads one JSON file into memory. It expects `version`,
`clearances`, `categories`, and `records` arrays. Each clearance contains
`dataset` (`triviaqa`, `searchqa`, or `quasar-t`), the exact source `version`,
`rightsEvidence`, and `approvedBy`. Every category contains `id`, `name`, and
`slug`. Each record contains `dataset`, source `version`, stable `recordId`,
`categoryId`, dollar `value` (100, 200, 300, 400, or 500), and `record`, the
original source object understood by the corresponding parser. Inputs and
clearance evidence must be reviewed independently; placeholder text is not
evidence. Protect the input file as source data.

```sh
npm run question-bank -- validate reviewed.json validation-report.json
npm run question-bank -- stage reviewed.json YOUR_QUESTION_BANK_TABLE
npm run question-bank -- activate reviewed.json YOUR_QUESTION_BANK_TABLE EXPECTED_PREVIOUS_VERSION
```

Use `NONE` for the expected previous version only when no active version exists.
Set the AWS region and credentials for the intended account before staging or
activating, and verify the table name. Validation does not connect to AWS. It
creates a new report without overwriting an existing file, containing counts
per category and value and quarantine identifiers/reasons, not raw records.
Protect this report as operational data. A nonzero exit indicates failure:
review and fix every rejected input, then write a fresh report. Staging and
activation both repeat validation and refuse any quarantined records. Staging
is immutable and resumable for identical inputs; activation separately verifies
the exact staged manifest and expected active version.

Validation checks source/version declarations, structural coverage, and whether
at least one unique 5-by-5 board can be selected within the bounded search. It
does not establish rights, factual accuracy, category relevance, difficulty
quality, near-duplicate coverage, sufficient randomized diversity, or runtime
performance. It does not acquire data or create the required human-reviewed
labels. Real-data sampling, release evidence, and operational evaluation remain
release gates, even when validation succeeds.

### Follow-up pilot results

The private v8-excluded candidate was revalidated: 2,789 assignments across
531 categories (2,635 SearchQA, 81 TriviaQA and 73 Quasar-T), with no
structural rejections or near-duplicate warnings. This only rechecks the
operator schema and board-selection feasibility; the 154 machine-prepared
TriviaQA and Quasar-T assignments remain unverified.

A complete SearchQA screen reran the deterministic 50-question sample from ten
of 530 surviving categories through Nova 2 Lite in ten batches of five. The
strict response parser covered all 50 IDs exactly once, with no malformed
responses; 11 were flagged and 39 were unflagged. Estimated inference cost was
$0.004404 using the recorded $0.33/$2.75 per-million input/output prices. This
supersedes the earlier incomplete 13-response artifact, which must not be used
as a complete screen. The model still made clear-looking false-positive
judgments, including treating dated historical events as time-sensitive and
flagging a capitalization-only answer form. A clean response is not evidence
of accuracy, and this category sample cannot estimate bank-wide defect rates.

A separate local seed-retrieval diagnostic used Nomic embeddings to rank the
top 30 of eight requested themes, then asked Llama 3.2 to judge 240
theme-question pairs from 1,846 TriviaQA and Quasar-T records not assigned to
the current v8 bank. The model accepted 123 pairs, but a deterministic
spot-check of 24 accepted pairs found at least 13 obvious off-theme matches.
Examples included Chicago treated as a world capital, *The Music Man* treated
as Shakespeare, a South Pole question treated as space exploration, and cricket
and football questions treated as baseball. Only one theme had model-labeled
accepted candidates in all five prior difficulty bands, and those bands are
not calibrated. This rejects the tested embedding-plus-local-model gate as a
safe automatic way to create new categories; it is not a factual-accuracy
evaluation or proof that semantic retrieval cannot work with a better,
validated gate.

The current category-seed matcher therefore remains conservative lexical
matching against existing bank categories; it does not establish question-level
fit or discover synonyms. The complete Jest suite passed (50 suites, 300
tests), as did `npx tsc --noEmit`. A local-only run generated the `INVENTIONS`
category and then a 5-by-5 board from the candidate with 25 unique questions.
This verifies selection shape, not factual quality, usage-history behavior or
live operation. No real-source bank was staged or activated. A representative
grounded playable-quality evaluation and version-specific source clearance are
still absent, so the real-source bank and production feature gates must remain
inactive.
