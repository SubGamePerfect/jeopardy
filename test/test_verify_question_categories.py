import importlib.util
import pathlib
import unittest
from unittest.mock import patch

path = pathlib.Path(__file__).resolve().parents[1] / "bin" / "verify-question-categories.py"
spec = importlib.util.spec_from_file_location("verify_question_categories", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class CategoryVerifierTests(unittest.TestCase):
    def setUp(self):
        self.item = {
            "dataset": "triviaqa", "recordId": "one", "fingerprint": "a" * 64,
            "recordDigest": "b" * 64, "clue": "Synthetic question?", "answer": "Answer",
        }
        self.sample = {"digest": "c" * 64, "items": [self.item]}
        self.classification = {"sampleDigest": self.sample["digest"], "items": [
            {key: self.item[key] for key in ("dataset", "recordId", "fingerprint", "recordDigest")},
        ]}

    def test_selects_category_and_records_verifier(self):
        vectors = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, -1], [1, 0]]
        with patch.object(module, "digest", return_value="d" * 64), \
                patch.object(module.classifier, "request", return_value={"embeddings": vectors}):
            output = module.enrich(self.sample, self.classification)
        self.assertEqual(output["items"][0]["categoryCheck"], "History")
        self.assertAlmostEqual(output["items"][0]["categoryMargin"], 1 - 2 ** -0.5)
        self.assertEqual(output["categoryVerifier"]["modelDigest"], "d" * 64)

    def test_rejects_mismatched_sample_or_embedding_response(self):
        with self.assertRaisesRegex(ValueError, "digest"):
            module.enrich(self.sample, {**self.classification, "sampleDigest": "bad"})
        with patch.object(module, "digest", return_value="d" * 64), \
                patch.object(module.classifier, "request", return_value={"embeddings": []}):
            with self.assertRaisesRegex(ValueError, "embedding"):
                module.enrich(self.sample, self.classification)

    def test_batches_inputs_and_validates_each_batch(self):
        calls = []

        def request(_path, data):
            calls.append(data["input"])
            return {"embeddings": [[1, 0] for _ in data["input"]]}

        with patch.object(module, "BATCH_SIZE", 3), \
                patch.object(module, "digest", return_value="d" * 64), \
                patch.object(module.classifier, "request", side_effect=request):
            output = module.enrich(self.sample, self.classification)
        self.assertEqual([len(batch) for batch in calls], [3, 3, 1])
        self.assertEqual(output["items"][0]["categoryCheck"], "History")
        self.assertEqual(output["items"][0]["categoryMargin"], 0)

        responses = [{"embeddings": [[1, 0]] * 3}, {"embeddings": []}]
        with patch.object(module, "BATCH_SIZE", 3), \
                patch.object(module, "digest", return_value="d" * 64), \
                patch.object(module.classifier, "request", side_effect=responses):
            with self.assertRaisesRegex(ValueError, "embedding"):
                module.enrich(self.sample, self.classification)


if __name__ == "__main__":
    unittest.main()
