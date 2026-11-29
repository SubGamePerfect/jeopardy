import importlib.util
import pathlib
import unittest
from unittest.mock import patch

path = pathlib.Path(__file__).resolve().parents[1] / "bin" / "classify-question-sample.py"
spec = importlib.util.spec_from_file_location("classify_question_sample", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ClassificationTests(unittest.TestCase):
    def setUp(self):
        self.item = {
            "dataset": "triviaqa", "recordId": "one", "fingerprint": "a" * 64,
            "recordDigest": "b" * 64, "clue": "Synthetic question?", "answer": "Answer",
        }
        self.sample = {"digest": "c" * 64, "items": [self.item]}
        self.label = '{"category":"History","difficulty":2,"selfContained":true,"answerUsable":true}'

    def test_records_model_and_identity_without_approving(self):
        with patch.object(module, "model_digest", return_value="d" * 64), \
                patch.object(module, "request", return_value={"response": self.label}) as request:
            result = module.classify(self.sample)
        self.assertEqual(result["sampleDigest"], self.sample["digest"])
        self.assertEqual(result["modelDigest"], "d" * 64)
        self.assertEqual(result["items"][0]["fingerprint"], self.item["fingerprint"])
        self.assertNotIn("reviewedBy", result["items"][0])
        self.assertEqual(request.call_args.args[0], "/api/generate")

    def test_requires_exact_installed_model_digest(self):
        with patch.object(module, "request", return_value={"models": [
            {"name": module.MODEL, "digest": "d" * 64},
        ]}):
            self.assertEqual(module.model_digest(), "d" * 64)
        with patch.object(module, "request", return_value={"models": [
            {"name": module.MODEL, "digest": "z" * 64},
        ]}):
            with self.assertRaises(ValueError):
                module.model_digest()

    def test_rejects_malformed_response_and_changed_model(self):
        with patch.object(module, "model_digest", return_value="d" * 64), \
                patch.object(module, "request", return_value={"response": '{"category":"Other","difficulty":true}'}):
            with self.assertRaises(ValueError):
                module.classify(self.sample)
        with patch.object(module, "model_digest", side_effect=["d" * 64, "e" * 64]), \
                patch.object(module, "request", return_value={"response": self.label}):
            with self.assertRaisesRegex(ValueError, "changed"):
                module.classify(self.sample)


if __name__ == "__main__":
    unittest.main()
