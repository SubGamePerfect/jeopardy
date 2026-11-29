import importlib.util
import pathlib
import unittest

path = pathlib.Path(__file__).resolve().parents[1] / "bin" / "screen-questions-bedrock.py"
spec = importlib.util.spec_from_file_location("screen_questions_bedrock", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ScreenQuestionsTest(unittest.TestCase):
    def test_prompt_item_sends_only_gameplay_fields(self):
        searchqa = {"dataset": "searchqa", "record": {
            "question": "Clue", "answer": "Answer", "category": "CAT", "air_date": "2000-01-01",
            "search_results": [{"snippet": "private"}]}}
        self.assertEqual(module.prompt_item(searchqa), {"clue": "Clue", "answer": "Answer", "category": "CAT"})
        trivia = {"dataset": "triviaqa", "record": {"Question": "Q", "Answer": {
            "Value": "A", "Aliases": ["A"] + [f"alias {i}" for i in range(10)]}}}
        self.assertEqual(module.prompt_item(trivia)["aliases"], [f"alias {i}" for i in range(5)])

    def test_parse_response_requires_exact_known_ids_and_flags(self):
        parsed = module.parse_response('Here: [{"id":"q0","flags":[]},{"id":"q1","flags":["ambiguous"],"note":"x"}]',
                                       ["q0", "q1"])
        self.assertEqual(parsed["q1"], {"flags": ["ambiguous"], "note": "x"})
        for text in ('[{"id":"q0","flags":[]}]', '[{"id":"q0","flags":["made_up"]},{"id":"q1","flags":[]}]',
                     '[{"id":"q0","flags":[]},{"id":"q0","flags":[]}]', "not json"):
            with self.assertRaises(module.InvalidResponse):
                module.parse_response(text, ["q0", "q1"])

    def test_controls_are_always_sampled(self):
        records = [{"dataset": d, "recordId": str(i), "record": {}} for d in ("a", "b") for i in range(10)]
        sample = module.select_sample(records, 2, "seed", [{"dataset": "a", "recordId": "7"}])
        self.assertEqual(len(sample), 5)
        self.assertIn(("a", "7"), {(r["dataset"], r["recordId"]) for r in sample})
        with self.assertRaises(ValueError):
            module.select_sample(records, 2, "seed", [{"dataset": "a", "recordId": "missing"}])


if __name__ == "__main__":
    unittest.main()
