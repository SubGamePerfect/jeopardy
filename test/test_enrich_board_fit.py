import importlib.util
import pathlib
import unittest

path = pathlib.Path(__file__).resolve().parents[1] / "bin" / "enrich-questions-bedrock.py"
spec = importlib.util.spec_from_file_location("enrich_questions_bedrock", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class BoardFitParseTest(unittest.TestCase):
    def test_accepts_the_shapes_the_model_returns(self):
        ids = ["q0", "q1"]
        self.assertEqual(module.parse_fit('[["q0", true], ["q1", false]]', ids), {"q0": True, "q1": False})
        self.assertEqual(module.parse_fit('```json\n[{"id": "q0", "valid": true}, {"id": "q1", "valid": false}]\n```', ids),
                         {"q0": True, "q1": False})
        self.assertEqual(module.parse_fit("[true, false]", ids), {"q0": True, "q1": False})
        self.assertEqual(module.parse_fit('[\n  {"id": "q0", "true"},\n  {"id": "q1", "false"}\n]', ids),
                         {"q0": True, "q1": False})

    def test_skips_unknown_ids_and_unclear_rows(self):
        self.assertEqual(module.parse_fit('[["q9", true], {"id": "q0", "a": true, "b": false}, ["q1", "yes"]]', ["q0", "q1"]), {})
        self.assertEqual(module.parse_fit("[true]", ["q0", "q1"]), {})


if __name__ == "__main__":
    unittest.main()
