import unittest

from mnemosyne.backends import ARMS, Memory, Router


def fact(key, text, answer, version=1, scope="a/x", entity="p", relation="knows"):
    return {
        "key": key,
        "text": text,
        "answer": answer,
        "version": version,
        "scope": scope,
        "entity": entity,
        "relation": relation,
    }


class BackendTests(unittest.TestCase):
    def test_routing(self):
        router = Router({"a/x": ["A", "D+C"]})
        self.assertEqual(router.choose("a/x", "user"), router.choose("a/x", "user"))
        self.assertEqual(
            {router.choose("a/x", str(i)) for i in range(50)}, {"A", "D+C"}
        )
        with self.assertRaises(KeyError):
            router.choose("b/x", "user")
        for options in [[], ["unknown"], "A"]:
            with self.assertRaises(ValueError):
                Router({"a/x": options})

    def test_boundaries(self):
        row = fact("k", "blue slot", "open")
        for arm in ARMS:
            with self.assertRaises(ValueError):
                Memory(arm, "a/x", [row, fact("z", "blue slot", "secret", scope="b/x")])
            with self.assertRaises(ValueError):
                Memory(arm, "a/x", [row, fact("k", "blue slot", "closed")])
            with Memory(arm, "a/x", [row, fact("k", "blue slot", "closed", 2)]) as m:
                self.assertEqual(m.ask("blue slot").answer, "closed")
                self.assertIsNone(m.ask("unknown").answer)

    def test_path(self):
        rows = [
            fact("a", "amber intro", "lee"),
            fact("b", "studio partner", "nova", entity="lee", relation="works-at"),
        ]
        with Memory("C", "a/x", rows) as m:
            self.assertEqual(m.ask("amber intro").sources, ("a@1", "b@1"))


class ScoreTests(unittest.TestCase):
    def test_scoring(self):
        from run import percentiles, quality, winner

        from mnemosyne.backends import Response

        self.assertEqual(percentiles(range(1000000, 101000000, 1000000)), [50, 95, 99])
        score = quality(Response("old", ("a@1", "b@1"), 0), "new", {"a@2", "b@1"})
        self.assertTrue(score["hallucination"])
        self.assertFalse(score["cited"])
        self.assertEqual(score["recall"], 0.5)
        self.assertEqual(score["precision"], 0.5)
        self.assertIsNone(
            winner([{"isolated": True, "rules": 0.99}, {"isolated": False}])
        )

    def test_config_and_refresh(self):
        from run import HERE, argparse, measure, yaml

        fixture = yaml.safe_load((HERE / "synthetic.yaml").read_text())
        scope = "cardea/personal-calendar"
        self.assertEqual(Router.load(HERE / "config.json").choose(scope, "user"), "A")
        result = measure(
            scope,
            fixture["layers"][scope],
            "A",
            argparse.Namespace(repeat=1, cpu_hour=1, lifetime=100, updates=2),
        )
        for field in ("rules", "correct", "isolated", "before", "fresh", "cited"):
            self.assertEqual(result[field], 1, field)
        self.assertGreater(result["cost"], 0)
