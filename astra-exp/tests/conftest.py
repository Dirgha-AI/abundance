import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
for sub in ("astra-exp/src", "post-labor-sim/src"):
    p = str(ROOT / sub)
    if p not in sys.path:
        sys.path.insert(0, p)
