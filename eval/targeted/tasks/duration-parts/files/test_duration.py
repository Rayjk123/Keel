import unittest

from duration import parse_duration


class DurationTest(unittest.TestCase):
    def test_single_units(self):
        self.assertEqual(parse_duration("45s"), 45)
        self.assertEqual(parse_duration("10m"), 600)


if __name__ == "__main__":
    unittest.main()
