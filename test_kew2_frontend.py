"""Run the native frontend suite in the verifier's checkout."""

from pathlib import Path
import subprocess
import unittest


class FrontendTests(unittest.TestCase):
    def test_native_frontend_suite(self):
        subprocess.run(["make", "test-frontend"], cwd=Path(__file__).resolve().parent, check=True)


if __name__ == "__main__":
    unittest.main()
