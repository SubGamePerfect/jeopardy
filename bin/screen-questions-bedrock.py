"""Screen ingested trivia questions for gameplay defects with a Bedrock model.

Sends only the clue, answer, up to five aliases and, for SearchQA, the original
Jeopardy category. Results are advisory flags: any flag, uncertainty or invalid
model response removes the question. A keep verdict is not fact verification.
"""
import argparse
import hashlib
import json
import pathlib
import random
import sys
import time

FLAGS = (
    "time_sensitive", "answer_suspect", "category_dependent", "missing_media",
    "ambiguous", "self_answering", "offensive", "uncertain",
)
MAX_ALIASES = 5
MAX_FIELD_LENGTH = 600

SYSTEM_PROMPT = """You screen trivia clues for a Jeopardy-style party game. Removing a good clue is cheap; keeping a bad one is costly. When unsure, flag it.

For each item you receive an id, a clue, its expected answer, optional accepted aliases, and sometimes the original show category. Return flags from this exact list:
- time_sensitive: the fact can change or may be outdated: current holders of offices or titles, records, rankings, "largest/most/latest" claims without a date, counts or populations, ongoing careers, prices, technology, or anything phrased in the present tense that may no longer be true.
- answer_suspect: the expected answer looks misspelled, truncated, malformed, or likely incorrect for the clue, or it is a list or multi-part answer that players could not reasonably give in full. Ignore letter case; lowercase answers are capitalized later.
- category_dependent: the clue is unintelligible or misleading without its original category title (wordplay, "this word", letter patterns, rhymes, quotation-mark puns, themed fragments). Do not flag clues that stand on their own.
- missing_media: the clue refers to a picture, video, audio, map, or person on stage ("seen here", "Clue Crew", "this sound").
- ambiguous: several different answers would be reasonable, or the clue is too vague to uniquely determine the answer.
- self_answering: the clue contains or trivially reveals the answer.
- offensive: slurs, sexual content, or material unsuitable for a family party game.
- uncertain: you cannot confidently judge the item.

Do not flag clues merely for being hard or old-fashioned when the fact is fixed in time. Historical events, firsts, facts anchored to a stated year or era, and works of fiction are not time_sensitive.

Respond with only a JSON array, one object per item in input order: {"id": "<id>", "flags": [...]}. Use an empty list for a clean item. If flags are present, add "note" with at most ten words. No other text."""


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def clip(value):
    text = " ".join(str(value).split())
    return text[:MAX_FIELD_LENGTH]


def prompt_item(entry):
    record, dataset = entry["record"], entry["dataset"]
    if dataset == "searchqa":
        item = {"clue": record["question"], "answer": record["answer"], "category": record.get("category", "")}
    elif dataset == "triviaqa":
        answer = record["Answer"]
        aliases = [a for a in answer.get("Aliases", []) if a != answer["Value"]][:MAX_ALIASES]
        item = {"clue": record["Question"], "answer": answer["Value"], "aliases": aliases}
    elif dataset == "quasar-t":
        item = {"clue": record["question"], "answer": record["answer"]}
    else:
        raise ValueError(f"Unsupported dataset {dataset}")
    result = {key: clip(value) for key, value in item.items() if isinstance(value, str) and value}
    if item.get("aliases"):
        result["aliases"] = [clip(alias) for alias in item["aliases"]]
    return result


def select_sample(records, per_source, seed, controls):
    by_source = {}
    for entry in records:
        by_source.setdefault(entry["dataset"], []).append(entry)
    control_keys = {(item["dataset"], item["recordId"]) for item in controls}
    rng = random.Random(seed)
    chosen = [entry for entry in records if (entry["dataset"], entry["recordId"]) in control_keys]
    if len(chosen) != len(control_keys):
        raise ValueError("Some control records are missing from the input")
    for dataset in sorted(by_source):
        pool = [entry for entry in by_source[dataset] if (dataset, entry["recordId"]) not in control_keys]
        chosen.extend(rng.sample(pool, min(per_source, len(pool))))
    rng.shuffle(chosen)
    return chosen


class InvalidResponse(ValueError):
    pass


def parse_response(text, ids):
    start, end = text.find("["), text.rfind("]")
    if start < 0 or end < start:
        raise InvalidResponse("No JSON array in model response")
    try:
        rows = json.loads(text[start:end + 1])
    except json.JSONDecodeError as error:
        raise InvalidResponse(f"Malformed JSON: {error}") from error
    if not isinstance(rows, list):
        raise InvalidResponse("Response is not a list")
    results = {}
    for row in rows:
        if (not isinstance(row, dict) or row.get("id") not in ids or row["id"] in results or
                not isinstance(row.get("flags"), list) or any(flag not in FLAGS for flag in row["flags"])):
            raise InvalidResponse("Invalid or duplicate result row")
        note = row.get("note", "")
        results[row["id"]] = {"flags": sorted(set(row["flags"])), "note": clip(note) if isinstance(note, str) else ""}
    if set(results) != set(ids):
        raise InvalidResponse("Response does not cover every item")
    return results


def screen_batch(client, model, batch):
    ids = [f"q{index}" for index in range(len(batch))]
    payload = [{"id": item_id, **prompt_item(entry)} for item_id, entry in zip(ids, batch)]
    response = client.converse(
        modelId=model,
        system=[{"text": SYSTEM_PROMPT}],
        messages=[{"role": "user", "content": [{"text": json.dumps(payload, ensure_ascii=False)}]}],
        inferenceConfig={"maxTokens": 60 * len(batch) + 200, "temperature": 0},
    )
    usage = response["usage"]
    text = "".join(part.get("text", "") for part in response["output"]["message"]["content"])
    try:
        parsed = parse_response(text, ids)
        error = None
    except InvalidResponse as failure:
        parsed, error = None, str(failure)
    results = []
    for item_id, entry in zip(ids, batch):
        result = parsed[item_id] if parsed else {"flags": ["invalid"], "note": error}
        results.append({
            "dataset": entry["dataset"], "recordId": entry["recordId"], "item": prompt_item(entry),
            **result, "keep": not result["flags"],
        })
    return results, usage, response.get("stopReason"), error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", help="Private ingested JSON with a records array")
    parser.add_argument("output")
    parser.add_argument("--per-source", type=int, default=64)
    parser.add_argument("--controls", help="JSON list of {dataset, recordId} known-defect controls")
    parser.add_argument("--seed", default="calibration-v1")
    parser.add_argument("--batch-size", type=int, default=20)
    parser.add_argument("--model", default="us.anthropic.claude-haiku-5-5")
    parser.add_argument("--region", default="us-east-1")
    parser.add_argument("--input-price", type=float, default=0.11, help="USD per million input tokens")
    parser.add_argument("--output-price", type=float, default=0.55, help="USD per million output tokens")
    args = parser.parse_args()
    if not 1 <= args.batch_size <= 50 or args.per_source < 1:
        parser.error("Invalid batch size or sample size")

    import boto3
    from botocore.config import Config
    from botocore.exceptions import ClientError

    source = json.loads(pathlib.Path(args.input).read_text())
    controls = json.loads(pathlib.Path(args.controls).read_text()) if args.controls else []
    sample = select_sample(source["records"], args.per_source, args.seed, controls)
    client = boto3.client("bedrock-runtime", region_name=args.region,
                          config=Config(retries={"mode": "adaptive", "max_attempts": 6}, read_timeout=120))
    results, totals, errors = [], {"inputTokens": 0, "outputTokens": 0, "requests": 0}, []
    started = time.monotonic()
    try:
        for offset in range(0, len(sample), args.batch_size):
            batch = sample[offset:offset + args.batch_size]
            batch_results, usage, stop_reason, error = screen_batch(client, args.model, batch)
            results.extend(batch_results)
            totals["inputTokens"] += usage["inputTokens"]
            totals["outputTokens"] += usage["outputTokens"]
            totals["requests"] += 1
            if error or stop_reason != "end_turn":
                errors.append({"batch": offset // args.batch_size, "stopReason": stop_reason, "error": error})
            print(f"Screened {len(results)}/{len(sample)}", file=sys.stderr)
    except ClientError as failure:
        print(f"Bedrock error: {failure}", file=sys.stderr)
        return 1
    control_keys = {(item["dataset"], item["recordId"]) for item in controls}
    for row in results:
        row["control"] = (row["dataset"], row["recordId"]) in control_keys
    cost = (totals["inputTokens"] * args.input_price + totals["outputTokens"] * args.output_price) / 1_000_000
    report = {
        "model": args.model, "region": args.region, "seed": args.seed, "batchSize": args.batch_size,
        "promptDigest": digest(SYSTEM_PROMPT), "scriptDigest": hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest(),
        "inputDigest": source.get("manifestDigest"), "count": len(results), "usage": totals,
        "prices": {"inputPerMillion": args.input_price, "outputPerMillion": args.output_price},
        "estimatedCostUsd": round(cost, 6), "seconds": round(time.monotonic() - started, 1),
        "errors": errors, "results": results,
    }
    pathlib.Path(args.output).write_text(json.dumps(report, indent=2, ensure_ascii=False))
    print(json.dumps({key: report[key] for key in ("count", "usage", "estimatedCostUsd", "seconds", "errors")}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
