import subprocess
import unittest
from pathlib import Path


class FrontendProfileTest(unittest.TestCase):
    def test_frontend(self):
        repository = Path(__file__).resolve().parents[1]
        subprocess.run(["make", "test-frontend"], cwd=repository, check=True)
