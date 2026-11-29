import argparse
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import unicodedata
import urllib.parse
import zipfile

_path = pathlib.Path(__file__).with_name("check-question-evidence.py")
_spec = importlib.util.spec_from_file_location("question_evidence", _path)
if _spec is None or _spec.loader is None:
    raise RuntimeError("Cannot load evidence validation")
_evidence = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_evidence)

MAX_RECORD_SIZE = 2_000_000
MAX_SAMPLE_SIZE = 1000


def original_text(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Invalid archived question text")
    return " ".join(value.split())


def identity_digest(parts):
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def verify_identity(item):
    clue, answer, aliases = item.get("clue"), item.get("answer"), item.get("aliases")
    if not isinstance(clue, str) or not isinstance(answer, str) or not isinstance(aliases, list) or \
            any(not isinstance(alias, str) for alias in aliases):
        raise ValueError("Invalid sampled question identity")
    normalized = [" ".join(unicodedata.normalize("NFKC", value).lower().split()) for value in (clue, answer)]
    if identity_digest(normalized) != item.get("questionId") or \
            identity_digest([clue, answer, aliases]) != item.get("revision"):
        raise ValueError("Sampled question fingerprint or revision does not match content")


def source_url(value):
    if not isinstance(value, str):
        return None
    if value.startswith("/url?"):
        params = urllib.parse.parse_qs(urllib.parse.urlsplit(value).query)
        values = params.get("q", [])
        if len(values) != 1:
            return None
        value = values[0]
    parts = urllib.parse.urlsplit(value)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        return None
    host = parts.hostname.lower().rstrip(".")
    if host in ("j-archive.com", "www.j-archive.com", "google.com", "www.google.com"):
        return None
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, parts.query, ""))


def extract(sample, archive):
    if not isinstance(sample, dict) or sample.get("version") != 1 or not isinstance(sample.get("items"), list):
        raise ValueError("Invalid evaluation sample")
    if not 0 < len(sample["items"]) <= MAX_SAMPLE_SIZE:
        raise ValueError("Evaluation sample must contain 1 to 1000 items")
    if len(archive.namelist()) != len(set(archive.namelist())):
        raise ValueError("Archive contains duplicate file names")
    items = []
    counts = {"notSearchQa": 0, "noUsableSnippet": 0, "withEvidence": 0}
    seen = set()
    for item in sample["items"]:
        if not isinstance(item, dict):
            raise ValueError("Invalid sampled item")
        if item.get("dataset") != "searchqa":
            counts["notSearchQa"] += 1
            continue
        verify_identity(item)
        sources = item.get("sources")
        if not isinstance(sources, list) or not sources:
            raise ValueError("Sampled question lacks source identity")
        source = sources[0]
        if not isinstance(source, dict) or source.get("dataset") != "searchqa":
            raise ValueError("Invalid SearchQA source identity")
        record_id = source.get("recordId")
        if not isinstance(record_id, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]+\.json", record_id):
            raise ValueError("Invalid archive record ID")
        try:
            info = archive.getinfo(record_id)
        except KeyError as error:
            raise ValueError(f"Archived record not found: {record_id}") from error
        if info.file_size > MAX_RECORD_SIZE:
            raise ValueError(f"Archived record too large: {record_id}")
        record = json.loads(archive.read(info))
        if not isinstance(record, dict):
            raise ValueError(f"Invalid archived record: {record_id}")
        if original_text(record.get("question")) != original_text(item.get("clue")) or \
                original_text(record.get("answer")).replace("\\'", "'") != original_text(item.get("answer")):
            raise ValueError(f"Archived clue or answer does not match sample: {record_id}")
        results = record.get("search_results")
        if not isinstance(results, list):
            raise ValueError(f"Invalid archived search results: {record_id}")
        excerpts = []
        used_urls = set()
        for result in results:
            if not isinstance(result, dict):
                raise ValueError(f"Invalid archived search result: {record_id}")
            url = source_url(result.get("url"))
            snippet = result.get("snippet")
            if not url or url in used_urls or not isinstance(snippet, str) or not snippet.strip():
                continue
            snippet = snippet.strip()
            if len(snippet) > _evidence.MAX_EVIDENCE_LENGTH:
                continue
            if sum(len(entry["text"]) for entry in excerpts) + len(snippet) > _evidence.MAX_TOTAL_EVIDENCE_LENGTH:
                break
            used_urls.add(url)
            excerpts.append({"id": f"snippet{len(excerpts) + 1}", "url": url, "text": snippet})
            if len(excerpts) == _evidence.MAX_SOURCES:
                break
        if not excerpts:
            counts["noUsableSnippet"] += 1
            continue
        prepared = {
            "questionId": item.get("questionId"), "revision": item.get("revision"),
            "category": item.get("categoryName"), "clue": item.get("clue"), "answer": item.get("answer"),
            "sources": excerpts,
        }
        _evidence.validate_item(prepared)
        identity = (prepared["questionId"], prepared["revision"])
        if identity in seen:
            raise ValueError("Duplicate sampled question revision")
        seen.add(identity)
        items.append(prepared)
        counts["withEvidence"] += 1
    return {"version": 1, "items": items}, counts


def main():
    parser = argparse.ArgumentParser(description="Extract private, unverified SearchQA snippets from a local archive")
    parser.add_argument("sample", type=pathlib.Path)
    parser.add_argument("archive", type=pathlib.Path)
    parser.add_argument("output", type=pathlib.Path)
    args = parser.parse_args()
    if args.output.exists():
        raise FileExistsError(f"Output already exists: {args.output}")
    sample_bytes = args.sample.read_bytes()
    sample = json.loads(sample_bytes)
    archive_hash = hashlib.sha256()
    with args.archive.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            archive_hash.update(chunk)
    with zipfile.ZipFile(args.archive) as archive:
        batch, counts = extract(sample, archive)
    if not batch["items"]:
        raise ValueError(f"No usable snippets in sample: {counts}")
    fd = os.open(args.output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        json.dump(batch, file, ensure_ascii=False, indent=2)
        file.write("\n")
    print(json.dumps({"sampleSha256": hashlib.sha256(sample_bytes).hexdigest(),
                      "archiveSha256": archive_hash.hexdigest(), **counts}))
    print("Snippets are unverified, possibly irrelevant or copied, and are not publication approval.")


if __name__ == "__main__":
    main()
