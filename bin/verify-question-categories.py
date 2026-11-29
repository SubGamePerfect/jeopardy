import argparse
import importlib.util
import json
import math
import os
import pathlib

path = pathlib.Path(__file__).with_name("classify-question-sample.py")
spec = importlib.util.spec_from_file_location("classify_question_sample", path)
classifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(classifier)
MODEL = "nomic-embed-text:latest"
LABELS = classifier.LABELS[:-1]
BATCH_SIZE = 64


def digest():
    matches = [model for model in classifier.request("/api/tags")["models"] if model.get("name") == MODEL]
    if len(matches) != 1 or not isinstance(matches[0].get("digest"), str) or not classifier.re.fullmatch(r"[a-f0-9]{64}", matches[0]["digest"]):
        raise ValueError(f"Local model {MODEL} is unavailable or has no valid digest")
    return matches[0]["digest"]


def enrich(sample, classifications):
    if classifications["sampleDigest"] != sample["digest"]:
        raise ValueError("Classification sample digest does not match")
    records = {(item["dataset"], item["recordId"]): item for item in sample["items"]}
    selected = []
    for item in classifications["items"]:
        source = records.get((item["dataset"], item["recordId"]))
        if not source or item["fingerprint"] != source["fingerprint"] or item["recordDigest"] != source["recordDigest"]:
            raise ValueError("Classification does not match source sample")
        selected.append(source)
    if not selected:
        raise ValueError("No classifications to verify")
    model_digest = digest()
    inputs = [f"search_query: trivia about {label}" for label in LABELS]
    inputs.extend(f"search_document: {item['clue']} Answer: {item['answer']}" for item in selected)
    vectors = []
    for offset in range(0, len(inputs), BATCH_SIZE):
        batch = inputs[offset:offset + BATCH_SIZE]
        response = classifier.request("/api/embed", {"model": MODEL, "input": batch})
        embeddings = response.get("embeddings")
        if not isinstance(embeddings, list) or len(embeddings) != len(batch):
            raise ValueError("Invalid embedding response")
        vectors.extend(embeddings)
    if not vectors or not isinstance(vectors[0], list) or not vectors[0]:
        raise ValueError("Invalid embedding response")
    length = len(vectors[0])
    if any(not isinstance(vector, list) or len(vector) != length or
           any(type(value) not in (int, float) or not math.isfinite(value) for value in vector)
           or not any(vector) for vector in vectors):
        raise ValueError("Invalid embedding vectors")
    def cosine(left, right):
        return sum(a * b for a, b in zip(left, right)) / math.sqrt(
            sum(a * a for a in left) * sum(b * b for b in right))
    for result, vector in zip(classifications["items"], vectors[len(LABELS):]):
        scores = [cosine(vector, candidate) for candidate in vectors[:len(LABELS)]]
        ranked = sorted(range(len(LABELS)), key=lambda index: scores[index], reverse=True)
        result["categoryCheck"] = LABELS[ranked[0]]
        result["categoryMargin"] = scores[ranked[0]] - scores[ranked[1]]
    if digest() != model_digest:
        raise ValueError("Embedding model changed during verification")
    return {**classifications, "categoryVerifier": {"model": MODEL, "modelDigest": model_digest}}


def main():
    parser = argparse.ArgumentParser(description="Cross-check a private question sample using local embeddings")
    parser.add_argument("sample", type=pathlib.Path)
    parser.add_argument("classifications", type=pathlib.Path)
    parser.add_argument("output", type=pathlib.Path)
    args = parser.parse_args()
    sample = json.loads(args.sample.read_text(encoding="utf-8"))
    classifications = json.loads(args.classifications.read_text(encoding="utf-8"))
    result = enrich(sample, classifications)
    fd = os.open(args.output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        json.dump(result, file, indent=2)
        file.write("\n")
    print(f"Cross-checked {len(result['items'])} machine category labels.")


if __name__ == "__main__":
    main()
