import unittest
from library.official.contexts import clean, expand


class ContextTest(unittest.TestCase):
    def test_masking_removes_names_not_roles_or_actions(self):
        names = {"frank", "summer", "ella", "ted", "momma", "mother"}
        self.assertEqual(clean("Ted and Ella", names, set(), set()), "")
        self.assertEqual(clean("Doctor Ella", names, set(), set()), "Doctor")
        self.assertEqual(clean("Momma", names, set(), set()), "Momma")
        self.assertEqual(
            clean("Ted Rescues His Mother", names, set(), set()), "someone Rescues His Mother"
        )
        self.assertEqual(clean("Summer Escape", names, set(), set()), "Summer Escape")
        self.assertEqual(clean("A rooftop chase (An Actor)", set(), set(), set()), "A rooftop chase")

    def test_actions_do_not_appear_without_evidence(self):
        self.assertEqual(expand("An empty hall", ""), "An empty hall")
        self.assertEqual(expand("Chase", "A complete story"), "Chase")
        self.assertEqual(expand("He purchases flowers", ""), "He purchases flowers")
        self.assertIn("A chase", expand("Outrunning the monster", ""))
        self.assertIn("captive", expand("The Kidnapping", ""))
        self.assertEqual(expand("", ""), "")
