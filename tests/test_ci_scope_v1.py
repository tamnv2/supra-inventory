import copy
import unittest
from tools.ci_scope_v1 import STATE, allowed_delta, inherited

class ScopeTests(unittest.TestCase):
    def test_state_only_addition(self):
        old = {"hard_guards": {"D172": "HOLD"}}
        new = {**old, "ci_scope_v1": copy.deepcopy(STATE)}
        self.assertTrue(allowed_delta({"ops/project-state.json"}, old, copy.deepcopy(new)))
        for path in ("web/src/App.tsx", "service/src/index.ts", "service/src/core.ts",
                     "ops/d172-release-authorization.json", "firebase/firestore.rules",
                     "tools/d167_release_gate.py", "android/app/build.gradle"):
            self.assertFalse(allowed_delta({path}, old, copy.deepcopy(new)))
        new["ci_scope_v1"]["production_deployed"] = True
        self.assertFalse(allowed_delta({"ops/project-state.json"}, old, new))
    def test_old_state_immutable(self):
        self.assertFalse(allowed_delta({"ops/project-state.json"}, {"hard_guards": True},
            {"hard_guards": False, "ci_scope_v1": copy.deepcopy(STATE)}))
    def test_exact_failure(self):
        old = (1, "not ok 1 - legacy marker\n# fail 1\n")
        self.assertTrue(inherited(old, old, "legacy marker", True))
        self.assertFalse(inherited(old, (1, old[1]+"extra failure"), "legacy marker", True))
        self.assertFalse(inherited(old, old, "unknown", True))
        self.assertFalse(inherited((0, ""), (0, ""), "unknown", True))

if __name__ == "__main__":
    unittest.main()
