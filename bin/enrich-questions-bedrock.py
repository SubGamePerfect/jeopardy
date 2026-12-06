"""Enrich prepared trivia questions with topic tags, answer types, difficulty and quality flags.

Subcommands:
  label  -- Bedrock Converse (default Nova 2 Lite); strict one-row-per-id validation, resumable JSONL output.
  embed  -- Titan Text Embeddings v2 (256-d, normalized) for labeled, unflagged questions.
  polish -- copy-edits clue text for display and gives a strict keep/reject verdict per item.
  era    -- the decade each question's knowledge belongs to and who would typically know it.
  board-fit -- for a built index, whether each board-pool question belongs under its category label.

Model output is advisory metadata. It is not fact verification.
"""
import argparse
import concurrent.futures
import hashlib
import json
import pathlib
import random
import re
import sys
import threading
import time

FLAGS = ("time_sensitive", "answer_suspect", "needs_context", "ambiguous", "self_answering",
         "offensive", "obscure", "uncertain")
MAX_FIELD = 400


def load_taxonomy(path):
    data = json.loads(pathlib.Path(path).read_text())
    return data["topics"], data["answerTypes"]


def system_prompt(topics, answer_types):
    topic_lines = "\n".join(f"{t['id']}: {t['label']}" for t in topics)
    return f"""You label trivia questions for a Jeopardy-style party game played by general adult audiences in the US and UK.

For each input item {{"id", "q" (question), "a" (expected answer)}} return one JSON array:
["<id>", [topics], "<answer_type>", percent_correct, "<display_answer>", [flags]]

topics: 1 or 2 topic ids copied exactly from the TOPICS list (never invent ids), most relevant first. Usually one topic is right. Add a second only if a player who picked that category would clearly consider the question on-topic. Tag what the question is about from a player's point of view: a question about the planet named after the Roman god of war is space first, mythology second.
answer_type: exactly one value from ANSWER_TYPES describing what the answer is.
percent_correct: integer 0-100, your estimate of the percentage of general adult players at a party who would answer correctly. Be precise and use the whole range. Anchors:
  95 "What is the capital of France?" -> Paris
  80 "Which planet is known as the Red Planet?" -> Mars
  55 "What is the chemical symbol for potassium?" -> K
  35 "Which US president was in office when the Peanuts strip began?" -> Harry Truman
  15 "What is the capital of Kyrgyzstan?" -> Bishkek
  5 "Which Soviet athlete has held the men's hammer throw world record since 1986?" -> Yuriy Sedykh
display_answer: the expected answer exactly as it should be shown to players. Fix only letter case (e.g. "harry truman" -> "Harry Truman", "PARIS" -> "Paris"), spacing, and obvious misspellings. Do not add words, locations, or explanations, and never replace it with a different answer.
flags: zero or more of:
- time_sensitive: may be outdated now (current office holders, records, "latest", counts, ages, ongoing careers, prices, current team rosters). Fixed historical facts are not time_sensitive.
- answer_suspect: the expected answer looks wrong, truncated, or not a proper answer to the question.
- needs_context: the question refers to missing media, a list, a previous question, or a category title, or is otherwise unintelligible alone.
- ambiguous: several different answers would be reasonable.
- self_answering: the question gives away the answer.
- offensive: unsuitable for a family party game.
- obscure: so obscure or so local that almost no general audience player could answer.
- uncertain: you cannot judge the item confidently.

Return a JSON array containing one such array per input item, in input order.

ANSWER_TYPES: {", ".join(answer_types)}

TOPICS:
{topic_lines}"""


def clip(value):
    return " ".join(str(value).split())[:MAX_FIELD]


class InvalidResponse(ValueError):
    pass


ANSWER_TYPE_SYNONYMS = {"thing": "thing.object", "person": "person.other", "place": "place.other",
                        "work": "work.other", "org": "org.other", "event": "event.other",
                        "person.singer": "person.musician", "work.musical": "work.play-musical",
                        "work.play": "work.play-musical", "work.award": "thing.award"}


def repair_id(value, vocabulary, synonyms=None):
    """Map a near-miss id onto the vocabulary, or return None."""
    if not isinstance(value, str):
        return None
    value = value.strip()
    if value in vocabulary:
        return value
    if synonyms and synonyms.get(value) in vocabulary:
        return synonyms[value]
    suffix = value.rsplit(".", 1)[-1]
    matches = [v for v in vocabulary if v.rsplit(".", 1)[-1] == suffix]
    return matches[0] if len(matches) == 1 else None


def parse_row(row, topic_ids, answer_types):
    if not isinstance(row, list) or len(row) != 6:
        raise InvalidResponse("bad row shape")
    _, topics, answer_type, difficulty, display, flags = row
    if not isinstance(topics, list):
        raise InvalidResponse("bad topics")
    topics = list(dict.fromkeys(t for t in (repair_id(t, topic_ids) for t in topics) if t))[:2]
    if not topics:
        raise InvalidResponse("no valid topics")
    answer_type = repair_id(answer_type, answer_types, ANSWER_TYPE_SYNONYMS)
    if not answer_type:
        raise InvalidResponse("bad answer type")
    if isinstance(difficulty, float) and difficulty.is_integer():
        difficulty = int(difficulty)
    if not isinstance(difficulty, int) or isinstance(difficulty, bool) or not 0 <= difficulty <= 100:
        raise InvalidResponse("bad percent_correct")
    if not isinstance(display, str) or not display.strip() or len(display) > 80:
        raise InvalidResponse("bad display answer")
    if not isinstance(flags, list) or any(f not in FLAGS for f in flags):
        raise InvalidResponse("bad flags")
    return {"topics": topics, "answerType": answer_type, "percentCorrect": difficulty,
            "displayAnswer": display.strip(), "flags": sorted(set(flags))}


def parse_rows(text, ids, topic_ids, answer_types):
    """Return ({id: label}, {id: error}); raise only when the response is unusable as a whole."""
    start, end = text.find("["), text.rfind("]")
    if start < 0 or end < start:
        raise InvalidResponse("no JSON array")
    try:
        rows = json.loads(text[start:end + 1])
    except json.JSONDecodeError as error:
        raise InvalidResponse(f"malformed JSON: {error}") from error
    if not isinstance(rows, list):
        raise InvalidResponse("not a list")
    out, bad = {}, {}
    for row in rows:
        item_id = row[0] if isinstance(row, list) and row else None
        if item_id not in ids or item_id in out:
            continue
        try:
            out[item_id] = parse_row(row, topic_ids, answer_types)
            bad.pop(item_id, None)
        except InvalidResponse as error:
            bad[item_id] = str(error)
    for item_id in ids - set(out):
        bad.setdefault(item_id, "missing from response")
    return out, bad


class Labeler:
    def __init__(self, client, model, prompt, topic_ids, answer_types, use_cache):
        self.client, self.model, self.prompt = client, model, prompt
        self.topic_ids, self.answer_types, self.use_cache = topic_ids, answer_types, use_cache
        self.lock = threading.Lock()
        self.usage = {"inputTokens": 0, "outputTokens": 0, "cacheReadInputTokens": 0,
                      "cacheWriteInputTokens": 0, "requests": 0, "invalid": 0}

    def call(self, batch):
        ids = [f"q{i}" for i in range(len(batch))]
        payload = [{"id": i, "q": clip(r["clue"]), "a": clip(r["answer"])}
                   for i, r in zip(ids, batch)]
        system = [{"text": self.prompt}]
        if self.use_cache:
            system.append({"cachePoint": {"type": "default"}})
        response = self.client.converse(
            modelId=self.model, system=system,
            messages=[{"role": "user", "content": [{"text": "INPUT ITEMS:\n" + json.dumps(payload, ensure_ascii=False) + "\n\nNow output the labels."}]}],
            inferenceConfig={"maxTokens": 70 * len(batch) + 300, "temperature": 0},
        )
        usage = response.get("usage", {})
        with self.lock:
            self.usage["requests"] += 1
            for key in ("inputTokens", "outputTokens", "cacheReadInputTokens", "cacheWriteInputTokens"):
                self.usage[key] += usage.get(key, 0)
        text = "".join(p.get("text", "") for p in response["output"]["message"]["content"])
        parsed, bad = parse_rows(text, set(ids), self.topic_ids, self.answer_types)
        labeled = [{"id": r["id"], **parsed[i]} for i, r in zip(ids, batch) if i in parsed]
        failed = [(r, bad[i]) for i, r in zip(ids, batch) if i in bad]
        return labeled, failed

    def label(self, batch, depth=0):
        try:
            labeled, failed = self.call(batch)
        except InvalidResponse as error:
            labeled, failed = [], [(r, str(error)) for r in batch]
        if failed:
            with self.lock:
                self.usage["invalid"] += len(failed)
        if failed and depth < 2:
            return labeled + self.label([r for r, _ in failed], depth + 1)
        return labeled + [{"id": r["id"], "error": e} for r, e in failed]


def read_jsonl(path):
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            if line.strip():
                yield json.loads(line)


def cmd_label(args):
    import boto3
    from botocore.config import Config

    topics, answer_types = load_taxonomy(args.taxonomy)
    prompt = system_prompt(topics, answer_types)
    records = list(read_jsonl(args.input))
    if args.sample:
        random.Random(args.seed).shuffle(records)
        records = records[:args.sample]
    output = pathlib.Path(args.output)
    done = set()
    if output.exists():
        done = {row["id"] for row in read_jsonl(output) if "error" not in row}
    todo = [r for r in records if r["id"] not in done]
    print(f"{len(records)} selected, {len(done)} already labeled, {len(todo)} to label", file=sys.stderr)
    client = boto3.client("bedrock-runtime", region_name=args.region,
                          config=Config(retries={"mode": "adaptive", "total_max_attempts": 8},
                                        read_timeout=120, max_pool_connections=args.workers + 4))
    labeler = Labeler(client, args.model, prompt, set(t["id"] for t in topics), set(answer_types), not args.no_cache)
    batches = [todo[i:i + args.batch_size] for i in range(0, len(todo), args.batch_size)]
    started, written = time.monotonic(), 0
    budget_hit = False
    with open(output, "a", encoding="utf-8") as sink, \
            concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {}
        queue = iter(batches)
        for batch in [next(queue, None) for _ in range(args.workers * 2)]:
            if batch:
                futures[pool.submit(labeler.label, batch)] = batch
        while futures:
            finished, _ = concurrent.futures.wait(futures, return_when=concurrent.futures.FIRST_COMPLETED)
            for future in finished:
                futures.pop(future)
                for row in future.result():
                    sink.write(json.dumps(row, ensure_ascii=False) + "\n")
                    written += 1
                sink.flush()
                cost = estimate_cost(labeler.usage, args)
                if cost > args.max_cost:
                    budget_hit = True
                if not budget_hit:
                    batch = next(queue, None)
                    if batch:
                        futures[pool.submit(labeler.label, batch)] = batch
            if written and written % 2000 < args.batch_size * args.workers:
                print(f"labeled {written}/{len(todo)} cost=${estimate_cost(labeler.usage, args):.3f} "
                      f"elapsed={time.monotonic() - started:.0f}s", file=sys.stderr)
    report = {"model": args.model, "promptDigest": hashlib.sha256(prompt.encode()).hexdigest(),
              "selected": len(records), "written": written, "usage": labeler.usage,
              "estimatedCostUsd": round(estimate_cost(labeler.usage, args), 4),
              "seconds": round(time.monotonic() - started, 1), "budgetStopped": budget_hit}
    print(json.dumps(report, indent=2))
    pathlib.Path(str(output) + ".report.json").write_text(json.dumps(report, indent=2))
    return 3 if budget_hit else 0


def estimate_cost(usage, args):
    uncached = usage["inputTokens"]
    return (uncached * args.input_price + usage["cacheReadInputTokens"] * args.input_price * 0.25 +
            usage["cacheWriteInputTokens"] * args.input_price + usage["outputTokens"] * args.output_price) / 1e6


def embed_text(clue, answer):
    return f"{clue} Answer: {answer}"


def cmd_embed(args):
    import boto3
    from botocore.config import Config

    prepared = {r["id"]: r for r in read_jsonl(args.prepared)}
    labels = [row for row in read_jsonl(args.labels) if "error" not in row and not row["flags"]]
    output = pathlib.Path(args.output)
    done = set()
    if output.exists():
        done = {row["id"] for row in read_jsonl(output)}
    todo = [row for row in labels if row["id"] not in done]
    print(f"{len(labels)} eligible, {len(todo)} to embed", file=sys.stderr)
    client = boto3.client("bedrock-runtime", region_name=args.region,
                          config=Config(retries={"mode": "adaptive", "total_max_attempts": 10},
                                        max_pool_connections=args.workers + 4))
    tokens = 0
    lock = threading.Lock()

    def one(row):
        nonlocal tokens
        record = prepared[row["id"]]
        body = json.dumps({"inputText": embed_text(record["clue"], row["displayAnswer"]),
                           "dimensions": 256, "normalize": True})
        result = json.loads(client.invoke_model(modelId=args.model, body=body)["body"].read())
        with lock:
            tokens += result.get("inputTextTokenCount", 0)
        vector = result["embedding"]
        if len(vector) != 256:
            raise ValueError("unexpected embedding size")
        return row["id"], vector

    started = time.monotonic()
    with open(output, "a", encoding="utf-8") as sink, \
            concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        for index, (item_id, vector) in enumerate(pool.map(one, todo), 1):
            sink.write(json.dumps({"id": item_id, "v": [round(x, 5) for x in vector]}) + "\n")
            if index % 5000 == 0:
                sink.flush()
                print(f"embedded {index}/{len(todo)} tokens={tokens}", file=sys.stderr)
    report = {"model": args.model, "count": len(todo), "tokens": tokens,
              "estimatedCostUsd": round(tokens * 0.02 / 1e6, 4), "seconds": round(time.monotonic() - started, 1)}
    print(json.dumps(report, indent=2))
    return 0

POLISH_PROMPT = """You are the strict final editor for a family trivia party game. Every item you approve is shown verbatim to players, so a wrong, outdated or ambiguous item is worse than a rejected good one.
For each input item you get an id, a question "q" and its answer "a".

1. Rewrite the question as clean, natural English: fix spelling, stray spaces and tokenizer artifacts ("Paul 's" -> "Paul's", "`` Diva ''" -> "\"Diva\""), use sentence case while keeping proper nouns, titles and acronyms capitalized, and end direct questions with a single "?". Never change the meaning, add facts or hints, or mention the answer.
2. Give exactly one verdict:
- "ok": you are confident the answer is correct today, it is the only reasonable answer, and the question is understandable.
- "wrong": the answer is factually wrong or misspelled beyond recognition (e.g. the Argo's helmsman was Tiphys, not Argus).
- "outdated": the fact has changed or depends on the current date (e.g. "Ecuador's currency is the sucre", "the busiest port is Rotterdam", a venue that has closed).
- "premise": the question contains a false or doubtful claim, myth or apocryphal story (e.g. "Howard Hughes founded TWA").
- "ambiguous": another answer would be equally correct (e.g. "Who was an Argonaut?", "Which city has a St Paul's Cathedral?").
- "unsafe": sexual, graphic or otherwise unsuitable for a family audience.
- "unclear": garbled, incomplete, or refers to something the player cannot see (a picture, a list, "these").
When unsure whether a fact is right, choose the matching reject verdict rather than "ok".
Output a JSON array with one [id, question, verdict] triple per item, in input order."""

POLISH_VERDICTS = {"ok", "wrong", "outdated", "premise", "ambiguous", "unsafe", "unclear"}
MESSY_CLUE = re.compile(r"``|''| '[a-z]\b| [,.?!;:]|\?\?| ` |\s{2,}")
WORD = re.compile(r"[A-Za-z][A-Za-z']*")


def is_messy(clue):
    if MESSY_CLUE.search(clue):
        return True
    words = WORD.findall(clue)
    long_words = [w for w in words if len(w) > 3]
    return len(long_words) >= 4 and sum(w[0].isupper() for w in long_words) >= 0.8 * len(long_words)


def parse_polish(text, ids):
    start, end = text.find("["), text.rfind("]")
    if start < 0 or end < start:
        raise InvalidResponse("no JSON array")
    try:
        rows = json.loads(text[start:end + 1])
    except json.JSONDecodeError as error:
        raise InvalidResponse(f"malformed JSON: {error}") from error
    out = {}
    for row in rows if isinstance(rows, list) else []:
        if (isinstance(row, list) and len(row) == 3 and row[0] in ids and row[0] not in out
                and isinstance(row[1], str) and row[1].strip() and row[2] in POLISH_VERDICTS):
            out[row[0]] = (row[1].strip(), row[2])
    return out


def cmd_polish(args):
    import boto3
    from botocore.config import Config

    labels = {row["id"]: row for row in read_jsonl(args.labels) if "error" not in row and not row["flags"]}
    sources = set(args.sources or [])
    records = [r for r in read_jsonl(args.prepared) if r["id"] in labels and
               (args.all or r["sources"][0]["dataset"] in sources or is_messy(r["clue"]))]
    output = pathlib.Path(args.output)
    done = {row["id"] for row in read_jsonl(output) if "error" not in row} if output.exists() else set()
    todo = [r for r in records if r["id"] not in done]
    print(f"{len(records)} selected, {len(done)} already polished, {len(todo)} to polish", file=sys.stderr)
    client = boto3.client("bedrock-runtime", region_name=args.region,
                          config=Config(retries={"mode": "adaptive", "total_max_attempts": 8},
                                        read_timeout=120, max_pool_connections=args.workers + 4))
    usage = {"inputTokens": 0, "outputTokens": 0, "cacheReadInputTokens": 0, "cacheWriteInputTokens": 0, "requests": 0}
    lock = threading.Lock()

    def one(batch, depth=0):
        ids = [f"q{i}" for i in range(len(batch))]
        payload = [{"id": i, "q": clip(r["clue"]), "a": clip(labels[r["id"]].get("displayAnswer") or r["answer"])}
                   for i, r in zip(ids, batch)]
        try:
            response = client.converse(
                modelId=args.model, system=[{"text": POLISH_PROMPT}, {"cachePoint": {"type": "default"}}],
                messages=[{"role": "user", "content": [{"text": "INPUT ITEMS:\n" + json.dumps(payload, ensure_ascii=False) +
                                                        "\n\nNow output the JSON array."}]}],
                inferenceConfig={"maxTokens": 60 * len(batch) + 300, "temperature": 0})
            with lock:
                usage["requests"] += 1
                for key in ("inputTokens", "outputTokens", "cacheReadInputTokens", "cacheWriteInputTokens"):
                    usage[key] += response.get("usage", {}).get(key, 0)
            parsed = parse_polish("".join(p.get("text", "") for p in response["output"]["message"]["content"]), set(ids))
        except InvalidResponse:
            parsed = {}
        done_rows = [{"id": r["id"], "clue": parsed[i][0], "verdict": parsed[i][1]} for i, r in zip(ids, batch) if i in parsed]
        missing = [r for i, r in zip(ids, batch) if i not in parsed]
        if missing and depth < 2:
            return done_rows + one(missing, depth + 1)
        return done_rows + [{"id": r["id"], "error": "missing from response"} for r in missing]

    batches = [todo[i:i + args.batch_size] for i in range(0, len(todo), args.batch_size)]
    started, written = time.monotonic(), 0
    with open(output, "a", encoding="utf-8") as sink, \
            concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        for rows in pool.map(one, batches):
            for row in rows:
                sink.write(json.dumps(row, ensure_ascii=False) + "\n")
            written += len(rows)
            if written % 2000 < args.batch_size:
                print(f"polished {written}/{len(todo)} cost=${estimate_cost(usage, args):.3f}", file=sys.stderr)
            if estimate_cost(usage, args) > args.max_cost:
                print("budget reached; stopping", file=sys.stderr)
                pool.shutdown(cancel_futures=True)
                break
    report = {"model": args.model, "promptDigest": hashlib.sha256(POLISH_PROMPT.encode()).hexdigest(),
              "selected": len(records), "written": written, "usage": usage,
              "estimatedCostUsd": round(estimate_cost(usage, args), 4), "seconds": round(time.monotonic() - started, 1)}
    print(json.dumps(report, indent=2))
    return 0


ERA_PROMPT = """You tag trivia questions for a party game played mostly by teens and young adults.
For each input item {"id", "q" (question), "a" (answer)} return one JSON array [id, era, audience].

era: the decade the question's subject became widely known, as a 4-digit year ending in 0 (1960, 1990, 2010, 2020).
Date the thing being asked about, not the people in it: a 1977 film is 1970, a 2015 hit song is 2010, a 1990s sitcom is 1990,
a record set in 2008 is 2000. Use null for knowledge with no particular modern decade: geography, science, language,
mythology, religion, classical art and music, and anything mainly before 1900.

audience: who would typically know the answer.
- "school": taught in school or general reference knowledge (geography, science, history, literature, maths, language).
- "pop-culture": entertainment, celebrities, music, film, TV, sport, games, internet, brands, food and everyday life.
- "specialist": needs a hobby, profession or deep fandom to know (obscure sports statistics, technical jargon, minor historical figures).

Output a JSON array with one [id, era, audience] triple per item, in input order."""

ERA_AUDIENCES = {"school", "pop-culture", "specialist"}


def parse_era(text, ids):
    start, end = text.find("["), text.rfind("]")
    if start < 0 or end < start:
        raise InvalidResponse("no JSON array")
    try:
        rows = json.loads(text[start:end + 1])
    except json.JSONDecodeError as error:
        raise InvalidResponse(f"malformed JSON: {error}") from error
    out = {}
    for row in rows if isinstance(rows, list) else []:
        if not (isinstance(row, list) and len(row) == 3 and row[0] in ids and row[0] not in out and row[2] in ERA_AUDIENCES):
            continue
        era = row[1]
        if isinstance(era, float) and era.is_integer():
            era = int(era)
        if era is not None and not (isinstance(era, int) and not isinstance(era, bool) and 1900 <= era <= 2030):
            continue
        out[row[0]] = (None if era is None else era // 10 * 10, row[2])
    return out


def cmd_era(args):
    import boto3
    from botocore.config import Config

    keep = None
    if args.keep:
        keep = {row["id"] for path in args.keep for row in read_jsonl(path) if row.get("verdict") == "ok"}
    labels = {row["id"]: row for row in read_jsonl(args.labels) if "error" not in row and not row["flags"]}
    records = [r for r in read_jsonl(args.prepared) if r["id"] in labels and (keep is None or r["id"] in keep)]
    if args.sample:
        random.Random(args.seed).shuffle(records)
        records = records[:args.sample]
    output = pathlib.Path(args.output)
    done = {row["id"] for row in read_jsonl(output) if "error" not in row} if output.exists() else set()
    todo = [r for r in records if r["id"] not in done]
    print(f"{len(records)} selected, {len(done)} already tagged, {len(todo)} to tag", file=sys.stderr)
    client = boto3.client("bedrock-runtime", region_name=args.region,
                          config=Config(retries={"mode": "adaptive", "total_max_attempts": 8},
                                        read_timeout=120, max_pool_connections=args.workers + 4))
    usage = {"inputTokens": 0, "outputTokens": 0, "cacheReadInputTokens": 0, "cacheWriteInputTokens": 0, "requests": 0}
    lock = threading.Lock()
    stop = threading.Event()

    def one(batch, depth=0):
        if stop.is_set():
            return []
        ids = [f"q{i}" for i in range(len(batch))]
        payload = [{"id": i, "q": clip(r["clue"]), "a": clip(labels[r["id"]].get("displayAnswer") or r["answer"])}
                   for i, r in zip(ids, batch)]
        try:
            response = client.converse(
                modelId=args.model, system=[{"text": ERA_PROMPT}, {"cachePoint": {"type": "default"}}],
                messages=[{"role": "user", "content": [{"text": "INPUT ITEMS:\n" + json.dumps(payload, ensure_ascii=False) +
                                                        "\n\nNow output the JSON array."}]}],
                inferenceConfig={"maxTokens": 25 * len(batch) + 200, "temperature": 0})
            with lock:
                usage["requests"] += 1
                for key in ("inputTokens", "outputTokens", "cacheReadInputTokens", "cacheWriteInputTokens"):
                    usage[key] += response.get("usage", {}).get(key, 0)
                if estimate_cost(usage, args) > args.max_cost:
                    stop.set()
            parsed = parse_era("".join(p.get("text", "") for p in response["output"]["message"]["content"]), set(ids))
        except InvalidResponse:
            parsed = {}
        rows = [{"id": r["id"], "era": parsed[i][0], "audience": parsed[i][1]} for i, r in zip(ids, batch) if i in parsed]
        missing = [r for i, r in zip(ids, batch) if i not in parsed]
        if missing and depth < 2:
            return rows + one(missing, depth + 1)
        return rows + [{"id": r["id"], "error": "missing from response"} for r in missing]

    batches = [todo[i:i + args.batch_size] for i in range(0, len(todo), args.batch_size)]
    started, written = time.monotonic(), 0
    with open(output, "a", encoding="utf-8") as sink, \
            concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        for rows in pool.map(one, batches):
            for row in rows:
                sink.write(json.dumps(row, ensure_ascii=False) + "\n")
            written += len(rows)
            if written % 5000 < args.batch_size:
                print(f"tagged {written}/{len(todo)} cost=${estimate_cost(usage, args):.3f}", file=sys.stderr)
    report = {"model": args.model, "promptDigest": hashlib.sha256(ERA_PROMPT.encode()).hexdigest(),
              "selected": len(records), "written": written, "usage": usage, "budgetStopped": stop.is_set(),
              "estimatedCostUsd": round(estimate_cost(usage, args), 4), "seconds": round(time.monotonic() - started, 1)}
    print(json.dumps(report, indent=2))
    return 3 if stop.is_set() else 0


BOARD_FIT_PROMPT = """You check trivia questions filed under one category of a Jeopardy-style party game board.
For each item, decide whether a player who picked the CATEGORY would accept the question as belonging to it.
Be generous: answer true when the question's subject is any member, example, part, practice or aspect of the category,
even an unusual or minor one (every religion, sect or sacred place belongs under a religions category; every animal,
its young, its anatomy or its classification belongs under an animals category).
Answer false only when the question's real subject is something else that merely mentions a word from the category or
sits next to it. Examples: under "Colors & Shapes", birthstones and zodiac signs are false, but "What colour are New York
taxis?" is true; under "Museums & Galleries", opera houses, concert halls and libraries are false; under an animals
category, human tribes and leather goods are false.
Output a JSON array with one [id, true|false] pair per item, in input order."""


BOARD_FIT_RECHECK_PROMPT = """You give a second opinion on trivia questions that were flagged as possibly not belonging under one
category of a Jeopardy-style party game board. The category's examples are only examples, never a complete list:
snooker, chess and sumo are "Other Sports"; Snoopy, Scooby-Doo and the Smurfs are "Animation"; any famous singer of
popular songs is "Pop Music"; any museum or gallery is "Museums & Galleries".
Answer true when a player who picked the CATEGORY would accept the question as fair for it.
Answer false only when the question's real subject clearly belongs to a different category, so the player would feel
cheated (birthstones under "Colors & Shapes", an opera house under "Museums & Galleries", a human tribe under "Animal Facts").
Output a JSON array with one [id, true|false] pair per item, in input order."""


FIT_PAIR = re.compile(r'"(q\d+)"[^\[\]{}]{0,40}?\b(true|false)\b')


def parse_fit(text, ids):
    """Reads [id, bool] pairs, {"id": .., <flag>: bool} objects, or bare booleans in input order."""
    start, end = text.find("["), text.rfind("]")
    if start < 0 or end < start:
        raise InvalidResponse("no JSON array")
    try:
        rows = json.loads(text[start:end + 1])
    except json.JSONDecodeError as error:
        # Nova sometimes writes near-JSON such as {"id": "q0", "true"}; pair each id with the verdict after it.
        pairs = {key: fit == "true" for key, fit in FIT_PAIR.findall(text[start:end + 1]) if key in ids}
        if not pairs:
            raise InvalidResponse(f"malformed JSON: {error}") from error
        return pairs
    if not isinstance(rows, list):
        raise InvalidResponse("not a JSON array")
    order = list(ids)
    if len(rows) == len(order) and all(isinstance(row, bool) for row in rows):
        return dict(zip(order, rows))
    verdicts = {}
    for row in rows:
        if isinstance(row, list) and len(row) == 2 and isinstance(row[1], bool):
            key, fit = row
        elif isinstance(row, dict):
            flags = [value for name, value in row.items() if name != "id" and isinstance(value, bool)]
            key, fit = row.get("id"), flags[0] if len(flags) == 1 else None
        else:
            continue
        if key in ids and isinstance(fit, bool):
            verdicts[key] = fit
    return verdicts


def cmd_board_fit(args):
    import gzip
    import boto3
    from botocore.config import Config

    meta = json.loads(gzip.decompress(pathlib.Path(args.index, "meta.json.gz").read_bytes()))
    topics = {topic["id"]: topic for topic in load_taxonomy(args.taxonomy)[0]}
    records = [{"id": row[0], "clue": row[1], "answer": row[2], "topic": meta["topics"][row[9]]}
               for row in meta["questions"] if row[9] >= 0 and meta["topics"][row[9]] in topics
               and (not args.topics or meta["topics"][row[9]] in args.topics)]
    prompt = BOARD_FIT_PROMPT
    if args.recheck:
        flagged = {(row["id"], row["topic"]) for row in read_jsonl(pathlib.Path(args.recheck)) if row.get("fit") is False}
        records = [r for r in records if (r["id"], r["topic"]) in flagged]
        prompt = BOARD_FIT_RECHECK_PROMPT
    output = pathlib.Path(args.output)
    done = {(row["id"], row["topic"]) for row in read_jsonl(output) if "error" not in row} if output.exists() else set()
    todo = [r for r in records if (r["id"], r["topic"]) not in done]
    print(f"{len(records)} board questions, {len(done)} already checked, {len(todo)} to check", file=sys.stderr)
    client = boto3.client("bedrock-runtime", region_name=args.region,
                          config=Config(retries={"mode": "adaptive", "total_max_attempts": 8},
                                        read_timeout=120, max_pool_connections=args.workers + 4))
    usage = {"inputTokens": 0, "outputTokens": 0, "cacheReadInputTokens": 0, "cacheWriteInputTokens": 0, "requests": 0}
    lock = threading.Lock()
    stop = threading.Event()

    def one(batch, depth=0):
        if stop.is_set():
            return []
        topic = topics[batch[0]["topic"]]
        ids = [f"q{i}" for i in range(len(batch))]
        payload = [{"id": i, "q": clip(r["clue"]), "a": clip(r["answer"])} for i, r in zip(ids, batch)]
        category = topic["label"] + (f" (for example: {', '.join(topic['aliases'])})" if topic.get("aliases") else "")
        try:
            response = client.converse(
                modelId=args.model, system=[{"text": prompt}, {"cachePoint": {"type": "default"}}],
                messages=[{"role": "user", "content": [{"text": f"CATEGORY: {category}\n\nITEMS:\n" +
                                                        json.dumps(payload, ensure_ascii=False) + "\n\nNow output the JSON array."}]}],
                inferenceConfig={"maxTokens": 20 * len(batch) + 100, "temperature": 0})
            with lock:
                usage["requests"] += 1
                for key in ("inputTokens", "outputTokens", "cacheReadInputTokens", "cacheWriteInputTokens"):
                    usage[key] += response.get("usage", {}).get(key, 0)
                if estimate_cost(usage, args) > args.max_cost:
                    stop.set()
            parsed = parse_fit("".join(p.get("text", "") for p in response["output"]["message"]["content"]), ids)
        except InvalidResponse:
            parsed = {}
        rows = [{"id": r["id"], "topic": r["topic"], "fit": parsed[i]} for i, r in zip(ids, batch) if i in parsed]
        missing = [r for i, r in zip(ids, batch) if i not in parsed]
        if missing and depth < 2:
            return rows + one(missing, depth + 1)
        return rows + [{"id": r["id"], "topic": r["topic"], "error": "missing from response"} for r in missing]

    by_topic = {}
    for r in todo:
        by_topic.setdefault(r["topic"], []).append(r)
    batches = [group[i:i + args.batch_size] for group in by_topic.values() for i in range(0, len(group), args.batch_size)]
    started, written = time.monotonic(), 0
    with open(output, "a", encoding="utf-8") as sink, \
            concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        for rows in pool.map(one, batches):
            for row in rows:
                sink.write(json.dumps(row, ensure_ascii=False) + "\n")
            written += len(rows)
            if written % 5000 < args.batch_size:
                print(f"checked {written}/{len(todo)} cost=${estimate_cost(usage, args):.3f}", file=sys.stderr)
    report = {"model": args.model, "promptDigest": hashlib.sha256(prompt.encode()).hexdigest(),
              "selected": len(records), "written": written, "usage": usage, "budgetStopped": stop.is_set(),
              "estimatedCostUsd": round(estimate_cost(usage, args), 4), "seconds": round(time.monotonic() - started, 1)}
    print(json.dumps(report, indent=2))
    return 3 if stop.is_set() else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    label = sub.add_parser("label")
    label.add_argument("input")
    label.add_argument("output")
    label.add_argument("--taxonomy", required=True)
    label.add_argument("--sample", type=int)
    label.add_argument("--seed", default="topic-enrich-v1")
    label.add_argument("--batch-size", type=int, default=25)
    label.add_argument("--workers", type=int, default=8)
    label.add_argument("--model", default="us.amazon.nova-2-lite-v1:0")
    label.add_argument("--region", default="us-east-1")
    label.add_argument("--input-price", type=float, default=0.33)
    label.add_argument("--output-price", type=float, default=2.75)
    label.add_argument("--max-cost", type=float, default=30.0)
    label.add_argument("--no-cache", action="store_true")
    embed = sub.add_parser("embed")
    embed.add_argument("prepared")
    embed.add_argument("labels")
    embed.add_argument("output")
    embed.add_argument("--model", default="amazon.titan-embed-text-v2:0")
    embed.add_argument("--region", default="us-east-1")
    embed.add_argument("--workers", type=int, default=16)
    polish = sub.add_parser("polish")
    polish.add_argument("prepared")
    polish.add_argument("labels")
    polish.add_argument("output")
    polish.add_argument("--sources", nargs="*", help="polish every row from these sources, plus messy rows elsewhere")
    polish.add_argument("--all", action="store_true", help="polish every labeled, unflagged row")
    polish.add_argument("--batch-size", type=int, default=25)
    polish.add_argument("--workers", type=int, default=8)
    polish.add_argument("--model", default="us.amazon.nova-2-lite-v1:0")
    polish.add_argument("--region", default="us-east-1")
    polish.add_argument("--input-price", type=float, default=0.33)
    polish.add_argument("--output-price", type=float, default=2.75)
    polish.add_argument("--max-cost", type=float, default=10.0)
    era = sub.add_parser("era")
    era.add_argument("prepared")
    era.add_argument("labels")
    era.add_argument("output")
    era.add_argument("--keep", nargs="*", help="only tag ids with an ok verdict in these curation/polish files")
    era.add_argument("--sample", type=int)
    era.add_argument("--seed", default="era-v1")
    era.add_argument("--batch-size", type=int, default=40)
    era.add_argument("--workers", type=int, default=8)
    era.add_argument("--model", default="us.amazon.nova-2-lite-v1:0")
    era.add_argument("--region", default="us-east-1")
    era.add_argument("--input-price", type=float, default=0.33)
    era.add_argument("--output-price", type=float, default=2.75)
    era.add_argument("--max-cost", type=float, default=10.0)
    fit = sub.add_parser("board-fit")
    fit.add_argument("index", help="directory holding a built meta.json.gz")
    fit.add_argument("output")
    fit.add_argument("--taxonomy", required=True)
    fit.add_argument("--topics", nargs="*", help="only check these board topics (for pilots)")
    fit.add_argument("--recheck", help="first-pass output; only its rejects are checked again with a lenient prompt")
    fit.add_argument("--batch-size", type=int, default=40)
    fit.add_argument("--workers", type=int, default=8)
    fit.add_argument("--model", default="us.amazon.nova-2-lite-v1:0")
    fit.add_argument("--region", default="us-east-1")
    fit.add_argument("--input-price", type=float, default=0.33)
    fit.add_argument("--output-price", type=float, default=2.75)
    fit.add_argument("--max-cost", type=float, default=5.0)
    args = parser.parse_args()
    if args.command == "board-fit":
        return cmd_board_fit(args)
    if args.command == "era":
        return cmd_era(args)
    if args.command == "polish":
        return cmd_polish(args)
    if args.command == "label":
        if not 1 <= args.batch_size <= 40:
            parser.error("batch size must be 1-40")
        return cmd_label(args)
    return cmd_embed(args)


if __name__ == "__main__":
    sys.exit(main())
