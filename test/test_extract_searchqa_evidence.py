import importlib.util
import io
import json
import pathlib
import unittest
import zipfile

path = pathlib.Path(__file__).resolve().parents[1] / "bin" / "extract-searchqa-evidence.py"
spec = importlib.util.spec_from_file_location("extract_searchqa_evidence", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def fixture():
    clue, answer, aliases = "What is the capital?", "Paris", []
    item = {
        "dataset": "searchqa", "questionId": module.identity_digest([clue.lower(), answer.lower()]),
        "revision": module.identity_digest([clue, answer, aliases]), "clue": clue, "answer": answer,
        "aliases": aliases, "categoryName": "Geography",
        "sources": [{"dataset": "searchqa", "recordId": "123.json", "datasetVersion": "test"}],
    }
    record = {
        "question": clue, "answer": answer,
        "search_results": [
            {"url": "/url?q=https%3A%2F%2Fexample.org%2Fa&other=1", "snippet": "Paris is a city."},
            {"url": "http://example.org/unsafe", "snippet": "skip"},
            {"url": "https://j-archive.com/test", "snippet": "skip"},
        ],
    }
    return {"version": 1, "items": [item]}, record


def archive(record):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as file:
        file.writestr("123.json", json.dumps(record))
    buffer.seek(0)
    return zipfile.ZipFile(buffer)


class SearchQaEvidenceExtraction(unittest.TestCase):
    def test_extracts_only_bounded_https_snippets_without_network(self):
        sample, record = fixture()
        with archive(record) as file:
            batch, counts = module.extract(sample, file)
        self.assertEqual(counts, {"notSearchQa": 0, "noUsableSnippet": 0, "withEvidence": 1})
        self.assertEqual(batch["items"][0]["sources"], [
            {"id": "snippet1", "url": "https://example.org/a", "text": "Paris is a city."}])
        self.assertEqual(batch["items"][0]["questionId"], sample["items"][0]["questionId"])

    def test_fails_for_tampered_sample_or_archive(self):
        sample, record = fixture()
        sample["items"][0]["answer"] = "Lyon"
        with archive(record) as file, self.assertRaisesRegex(ValueError, "fingerprint or revision"):
            module.extract(sample, file)
        sample, record = fixture()
        record["answer"] = "Lyon"
        with archive(record) as file, self.assertRaisesRegex(ValueError, "does not match"):
            module.extract(sample, file)

    def test_counts_missing_evidence_and_unrelated_datasets(self):
        sample, record = fixture()
        record["search_results"] = [{"url": "http://example.org", "snippet": "Paris"}]
        sample["items"].append({"dataset": "triviaqa"})
        with archive(record) as file:
            batch, counts = module.extract(sample, file)
        self.assertEqual(batch["items"], [])
        self.assertEqual(counts, {"notSearchQa": 1, "noUsableSnippet": 1, "withEvidence": 0})

    def test_rejects_duplicate_and_unavailable_records(self):
        sample, record = fixture()
        sample["items"].append(dict(sample["items"][0]))
        with archive(record) as file, self.assertRaisesRegex(ValueError, "Duplicate sampled"):
            module.extract(sample, file)
        sample, record = fixture()
        sample["items"][0]["sources"][0]["recordId"] = "../123.json"
        with archive(record) as file, self.assertRaisesRegex(ValueError, "record ID"):
            module.extract(sample, file)


if __name__ == "__main__":
    unittest.main()
