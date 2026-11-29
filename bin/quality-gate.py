"""Release quality gate for the topic bank.

sample: draw a seeded random sample of unflagged, labeled questions per source.
review: an independent reviewer model judges each item against Wikipedia evidence (resumable).
report: per-source playable rate with a Wilson 95% lower bound against a release threshold.

Automated review is not human verification; treat results as an estimate.
"""
import argparse
import concurrent.futures
import json
import math
import pathlib
import random
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import boto3
from botocore.config import Config

USER_AGENT = "JeopardyPartyGame/1.0 (https://jeopardy.allmon.digital; quality review)"
MAX_PASSAGE_CHARS = 3000
MIN_REQUEST_INTERVAL = 0.3
_request_lock = threading.Lock()
_last_request = [0.0]

REVIEW_SYSTEM = """You are a careful fact-checker reviewing trivia questions for a family party game.
You get one clue, its answer, its assigned topics and Wikipedia passages that may or may not be relevant.
Judge with the passages AND your own knowledge; missing evidence is not a reason to reject a correct answer.
Reply with one JSON object:
{"evidence": "supports" | "contradicts" | "insufficient", "answerCorrect": true|false, "selfContained": true|false, "unambiguous": true|false, "familySafe": true|false, "topicFits": true|false, "note": "<short reason when anything is false>"}

evidence: whether the passages support or contradict the answer, or say too little about it.
answerCorrect: false only if you are confident the answer is wrong, incomplete (e.g. "play" instead of the play's title) or rests on a false premise; minor spelling variants are fine.
selfContained: false only if the clue refers to something the player cannot see, such as a picture, audio, a list ("these films") or an earlier question. Needing trivia knowledge is expected and is NOT a reason for false.
unambiguous: false only if a well-informed player could give a different, equally correct answer.
familySafe: suitable for a general audience party game.
topicFits: the first assigned topic id describes the question's subject (e.g. a French president tagged government.us-presidents is false; Roman gods tagged belief.greek-myth is false)."""


def read_jsonl(path):
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def wilson_lower(successes, total, z=1.96):
    if total == 0:
        return 0.0
    p = successes / total
    centre = p + z * z / (2 * total)
    margin = z * math.sqrt(p * (1 - p) / total + z * z / (4 * total * total))
    return (centre - margin) / (1 + z * z / total)


def sample(args):
    labels = {}
    for row in read_jsonl(args.labels):
        if "error" not in row:
            labels[row["id"]] = row
    by_source = {}
    for row in read_jsonl(args.prepared):
        label = labels.get(row["id"])
        if label is None or label["flags"]:
            continue
        by_source.setdefault(row["sources"][0]["dataset"], []).append({
            "id": row["id"], "source": row["sources"][0]["dataset"], "clue": row["clue"],
            "answer": label.get("displayAnswer") or row["answer"], "topics": label["topics"],
        })
    rng = random.Random(args.seed)
    picked = []
    for source in sorted(by_source):
        if args.sources and source not in args.sources:
            continue
        pool = by_source[source]
        picked.extend(rng.sample(pool, min(args.per_source, len(pool))))
        print(f"{source}: sampled {min(args.per_source, len(pool))} of {len(pool)}", file=sys.stderr)
    with open(args.out, "w", encoding="utf-8") as handle:
        for item in picked:
            handle.write(json.dumps(item, ensure_ascii=False) + "\n")


def wikipedia(params):
    query = urllib.parse.urlencode({"format": "json", "formatversion": "2", **params})
    request = urllib.request.Request(f"https://en.wikipedia.org/w/api.php?{query}", headers={"User-Agent": USER_AGENT})
    for attempt in range(6):
        with _request_lock:
            wait = _last_request[0] + MIN_REQUEST_INTERVAL - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            _last_request[0] = time.monotonic()
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == 5:
                raise
            retry_after = error.headers.get("Retry-After", "")
            time.sleep(float(retry_after) if retry_after.isdigit() else 5 * (attempt + 1))
        except OSError:
            if attempt == 5:
                raise
            time.sleep(2 * (attempt + 1))
    return {}


def passages_for(item):
    ids = []
    for query, limit in ((item["answer"], 2), (item["clue"][:250], 2)):
        result = wikipedia({"action": "query", "list": "search", "srsearch": query, "srlimit": str(limit), "srnamespace": "0"})
        for hit in result.get("query", {}).get("search", []):
            if hit.get("pageid") not in ids:
                ids.append(hit["pageid"])
    if not ids:
        return []
    pages = wikipedia({"action": "query", "prop": "extracts", "exintro": "1", "explaintext": "1",
                       "exlimit": str(len(ids)), "pageids": "|".join(map(str, ids))})
    return [{"title": page["title"], "text": page.get("extract", "")[:MAX_PASSAGE_CHARS]}
            for page in pages.get("query", {}).get("pages", []) if page.get("extract")]


def parse_verdict(text):
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        raise ValueError("no JSON object")
    verdict = json.loads(match.group(0))
    if verdict.get("evidence") not in ("supports", "contradicts", "insufficient"):
        raise ValueError("bad evidence value")
    for field in ("answerCorrect", "selfContained", "unambiguous", "familySafe", "topicFits"):
        value = verdict.get(field)
        if isinstance(value, str) and value.strip().lower() in ("true", "false"):
            verdict[field] = value.strip().lower() == "true"
        elif not isinstance(value, bool):
            raise ValueError(f"bad {field}: {value!r}")
    return verdict


def review(args):
    items = read_jsonl(args.sample)
    out = pathlib.Path(args.out)
    done = {row["id"] for row in read_jsonl(out) if "error" not in row} if out.exists() else set()
    todo = [item for item in items if item["id"] not in done]
    print(f"{len(items)} items, {len(done)} reviewed, {len(todo)} to review", file=sys.stderr)
    client = boto3.client("bedrock-runtime", region_name=args.region,
                          config=Config(retries={"total_max_attempts": 6, "mode": "adaptive"}, read_timeout=60))
    usage = {"input": 0, "output": 0}

    def one(item):
        try:
            passages = passages_for(item)
            user = (f"INPUT:\n{json.dumps({'clue': item['clue'], 'answer': item['answer'], 'topics': item['topics'], 'passages': passages}, ensure_ascii=False)}"
                    "\n\nNow output the JSON verdict.")
            response = client.converse(
                modelId=args.model, system=[{"text": REVIEW_SYSTEM}],
                messages=[{"role": "user", "content": [{"text": user}]}],
                inferenceConfig={"maxTokens": 300, "temperature": 0},
            )
            usage["input"] += response["usage"]["inputTokens"]
            usage["output"] += response["usage"]["outputTokens"]
            text = "".join(part.get("text", "") for part in response["output"]["message"]["content"])
            return {**item, "passageTitles": [p["title"] for p in passages], "verdict": parse_verdict(text)}
        except (ValueError, OSError, client.exceptions.ValidationException) as error:
            return {"id": item["id"], "error": str(error)}

    with open(out, "a", encoding="utf-8") as handle, concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
        for count, row in enumerate(pool.map(one, todo), 1):
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")
            if count % 25 == 0:
                print(f"reviewed {count}/{len(todo)} tokens in={usage['input']} out={usage['output']}", file=sys.stderr)
    cost = usage["input"] / 1e6 * args.input_price + usage["output"] / 1e6 * args.output_price
    print(f"done tokens in={usage['input']} out={usage['output']} cost=${cost:.3f}", file=sys.stderr)


def playable(verdict):
    return (verdict["answerCorrect"] and verdict["evidence"] != "contradicts" and verdict["selfContained"]
            and verdict["unambiguous"] and verdict["familySafe"] and verdict["topicFits"])


def report(args):
    rows = {}
    for row in read_jsonl(args.reviews):
        if "error" not in row:
            rows[row["id"]] = row
    summary = {}
    for source in sorted({row["source"] for row in rows.values()}):
        group = [row for row in rows.values() if row["source"] == source]
        ok = sum(playable(row["verdict"]) for row in group)
        failures = {}
        for row in group:
            for field in ("answerCorrect", "selfContained", "unambiguous", "familySafe", "topicFits"):
                if not row["verdict"][field]:
                    failures[field] = failures.get(field, 0) + 1
            if row["verdict"]["evidence"] == "contradicts":
                failures["contradicted"] = failures.get("contradicted", 0) + 1
        lower = wilson_lower(ok, len(group))
        summary[source] = {"reviewed": len(group), "playable": ok, "rate": round(ok / len(group), 4),
                           "wilsonLower95": round(lower, 4), "threshold": args.threshold,
                           "passes": lower >= args.threshold, "failures": failures}
    print(json.dumps(summary, indent=2))
    if args.examples:
        for row in rows.values():
            if not playable(row["verdict"]):
                print(f"- [{row['source']}] {row['clue']} -> {row['answer']} | {row['verdict'].get('note', '')}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    s = commands.add_parser("sample")
    s.add_argument("--prepared", required=True)
    s.add_argument("--labels", required=True)
    s.add_argument("--per-source", type=int, default=200)
    s.add_argument("--sources", nargs="*")
    s.add_argument("--seed", type=int, default=20261128)
    s.add_argument("--out", required=True)
    r = commands.add_parser("review")
    r.add_argument("--sample", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--model", default="us.amazon.nova-pro-v1:0")
    r.add_argument("--region", default="us-east-1")
    r.add_argument("--workers", type=int, default=4)
    r.add_argument("--input-price", type=float, default=0.80, help="USD per million input tokens")
    r.add_argument("--output-price", type=float, default=3.20, help="USD per million output tokens")
    p = commands.add_parser("report")
    p.add_argument("--reviews", required=True)
    p.add_argument("--threshold", type=float, default=0.85)
    p.add_argument("--examples", action="store_true")
    args = parser.parse_args()
    {"sample": sample, "review": review, "report": report}[args.command](args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
