import unittest
from mnemosyne.backends import Router, Memory, ARMS


def fact(key, text, answer, version=1, scope="a/x", entity="p", relation="knows"):
    return dict(
        key=key,
        text=text,
        answer=answer,
        version=version,
        scope=scope,
        entity=entity,
        relation=relation,
    )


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
