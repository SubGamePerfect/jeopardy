import importlib.util
import json
import pathlib
import unittest
from unittest.mock import patch

path = pathlib.Path(__file__).resolve().parents[1] / "bin" / "check-question-evidence.py"
spec = importlib.util.spec_from_file_location("check_question_evidence", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def fixture():
    return {
        "questionId": "a" * 64, "revision": "b" * 64, "category": "Geography",
        "clue": "What is the capital of France?", "answer": "Paris",
        "sources": [{"id": "source1", "url": "https://example.org/article",
                     "text": "Paris is the capital of France."}],
    }


class EvidenceChecks(unittest.TestCase):
    def test_supported_verdict_is_bound_to_exact_source_and_question(self):
        item = fixture()
        answer = {"verdict": "supported", "sourceId": "source1",
                  "quote": "Paris is the capital of France."}
        with patch.object(module._client, "request", return_value={"response": json.dumps(answer)}) as request:
            result = module.check_item(item)
        self.assertEqual(result["inputDigest"], module.canonical_digest(item))
        self.assertEqual(result["questionId"], item["questionId"])
        self.assertEqual(result["quote"], answer["quote"])
        self.assertNotIn(item["sources"][0]["url"], request.call_args.args[1]["prompt"])
        changed = fixture()
        changed["answer"] = "Lyon"
        self.assertNotEqual(module.canonical_digest(changed), result["inputDigest"])

    def test_rejects_fabricated_quote_and_unrecognized_source(self):
        for answer in (
            {"verdict": "supported", "sourceId": "source1", "quote": "Invented"},
            {"verdict": "supported", "sourceId": "source2", "quote": "Paris"},
            {"verdict": "uncertain", "sourceId": "source1", "quote": "Paris"},
            {"verdict": "supported", "sourceId": "source1", "quote": ""},
        ):
            with self.subTest(answer=answer), patch.object(module._client, "request",
                                                           return_value={"response": json.dumps(answer)}):
                with self.assertRaises(ValueError):
                    module.check_item(fixture())

    def test_requires_bounded_private_evidence_with_https_identifiers(self):
        for sources in (
            [],
            [{"id": "s", "url": "http://example.org/", "text": "Evidence"}],
            [{"id": "s", "url": "https://user@example.org/", "text": "Evidence"}],
            [{"id": "s", "url": "https://example.org/", "text": "x" * 12001}],
            [{"id": "s1", "url": "https://example.org/", "text": "x" * 6001},
             {"id": "s2", "url": "https://example.org/", "text": "x" * 6000}],
            [{"id": "s", "url": "https://example.org/", "text": "ok"}] * 2,
        ):
            item = fixture()
            item["sources"] = sources
            with self.subTest(sources=sources), self.assertRaises(ValueError):
                module.validate_item(item)

    def test_rejects_duplicate_items_and_model_changes(self):
        item = fixture()
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            module.assess({"version": 1, "items": [item, item]})
        answer = {"verdict": "uncertain", "sourceId": None, "quote": None}
        with patch.object(module._client, "model_digest", side_effect=["a" * 64, "b" * 64]), \
             patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            with self.assertRaisesRegex(ValueError, "changed"):
                module.assess({"version": 1, "items": [item]})

    def test_batch_is_bound_to_input_and_local_model(self):
        batch = {"version": 1, "items": [fixture()]}
        answer = {"verdict": "supported", "sourceId": "source1",
                  "quote": "Paris is the capital of France."}
        with patch.object(module._client, "model_digest", return_value="d" * 64), \
             patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            result = module.assess(batch)
        self.assertEqual(result["batchDigest"], module.canonical_digest(batch))
        self.assertEqual(result["modelDigest"], "d" * 64)
        self.assertRegex(result["assessorDigest"], r"^[a-f0-9]{64}$")
        self.assertRegex(result["clientDigest"], r"^[a-f0-9]{64}$")
        self.assertEqual(result["items"][0]["revision"], "b" * 64)
        self.assertNotIn("reviewedBy", result["items"][0])

    def test_rejects_code_change_during_batch(self):
        answer = {"verdict": "uncertain", "sourceId": None, "quote": None}
        with patch.object(module, "implementation_digests", side_effect=[{"assessorDigest": "a"}, {"assessorDigest": "b"}]), \
             patch.object(module._client, "model_digest", return_value="d" * 64), \
             patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            with self.assertRaisesRegex(ValueError, "code changed"):
                module.assess({"version": 1, "items": [fixture()]})

    def test_batch_records_invalid_model_output_and_continues(self):
        first = fixture()
        second = fixture()
        second["questionId"] = "c" * 64
        bad = {"verdict": "supported", "sourceId": "source1", "quote": "Invented"}
        good = {"verdict": "uncertain", "sourceId": None, "quote": None}
        with patch.object(module._client, "model_digest", return_value="d" * 64), \
             patch.object(module._client, "request", side_effect=[
                 {"response": json.dumps(bad)}, {"response": json.dumps(good)}]):
            result = module.assess({"version": 1, "items": [first, second]})
        self.assertEqual([item["verdict"] for item in result["items"]], ["invalid", "uncertain"])
        self.assertIn("does not match", result["items"][0]["reason"])

    def test_uncertain_is_not_treated_as_support(self):
        answer = {"verdict": "uncertain", "sourceId": None, "quote": None}
        with patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            self.assertEqual(module.check_item(fixture())["verdict"], "uncertain")

    def test_support_without_answer_in_quote_is_rejected(self):
        answer = {"verdict": "supported", "sourceId": "source1", "quote": "capital of France"}
        with patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            result = module.check_item(fixture())
        self.assertEqual(result["verdict"], "uncertain")
        self.assertIn("canonical answer", result["reason"])
        self.assertIsNone(result["quote"])

    def test_numeric_answer_does_not_match_part_of_a_larger_number(self):
        item = fixture()
        item["answer"] = "5"
        item["sources"][0]["text"] = "The count is 15."
        answer = {"verdict": "supported", "sourceId": "source1", "quote": "The count is 15."}
        with patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            self.assertEqual(module.check_item(item)["verdict"], "uncertain")

    def test_rejects_question_answer_echo_as_evidence(self):
        item = fixture()
        item["sources"][0]["text"] = "What is the capital of France? Paris"
        answer = {"verdict": "supported", "sourceId": "source1",
                  "quote": "What is the capital of France? Paris"}
        with patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            result = module.check_item(item)
        self.assertEqual(result["verdict"], "uncertain")
        self.assertIn("repeats the clue", result["reason"])

    def test_excerpt_mode_preserves_source_text_and_rejects_unknown_ids(self):
        item = fixture()
        item["sources"][0]["text"] = "Unrelated text. " * 60 + "Paris is the capital of France."
        excerpts = module.evidence_excerpts(item["sources"])
        self.assertGreater(len(excerpts), 1)
        self.assertTrue(all(excerpt["text"] in item["sources"][0]["text"] for excerpt in excerpts))
        chosen = next(excerpt for excerpt in excerpts if "Paris" in excerpt["text"])
        answer = {"verdict": "supported", "excerptId": chosen["id"]}
        with patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            result = module.check_item(item, "excerpt")
        self.assertEqual(result["quote"], chosen["text"])
        self.assertEqual(result["sourceId"], "source1")
        with patch.object(module._client, "request", return_value={
            "response": json.dumps({"verdict": "supported", "excerptId": "missing"})}):
            with self.assertRaisesRegex(ValueError, "valid excerpt"):
                module.check_item(item, "excerpt")

    def test_excerpt_mode_uncertain_requires_null_citation(self):
        answer = {"verdict": "uncertain", "excerptId": "excerpt1"}
        with patch.object(module._client, "request", return_value={"response": json.dumps(answer)}):
            with self.assertRaisesRegex(ValueError, "must not cite"):
                module.check_item(fixture(), "excerpt")


if __name__ == "__main__":
    unittest.main()
