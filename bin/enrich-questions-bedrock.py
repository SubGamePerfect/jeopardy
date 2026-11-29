"""Enrich prepared trivia questions with topic tags, answer types, difficulty and quality flags.

Subcommands:
  label  -- Bedrock Converse (default Nova 2 Lite); strict one-row-per-id validation, resumable JSONL output.
  embed  -- Titan Text Embeddings v2 (256-d, normalized) for labeled, unflagged questions.

Model output is advisory metadata. It is not fact verification.
"""
import argparse
import concurrent.futures
import hashlib
import json
import pathlib
import random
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
    args = parser.parse_args()
    if args.command == "label":
        if not 1 <= args.batch_size <= 40:
            parser.error("batch size must be 1-40")
        return cmd_label(args)
    return cmd_embed(args)


if __name__ == "__main__":
    sys.exit(main())
