"""Command-line entry point for the ASTRA-EXP-1 harness."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .engine import AstraEconomy
from .params import Params
from .pilot import run_pilot
from .solver import check_gate_on_instance, independent_conservation
from .verify import verify_receipt_file
from .witness import both as both_witnesses


def _cmd_run(args: argparse.Namespace) -> int:
    result = AstraEconomy(args.arm, args.adversary, args.shock, args.seed).run()
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / f"{args.arm}_{args.adversary}_{args.shock}_seed{args.seed}.json").write_text(
            json.dumps(result.receipt, sort_keys=True), encoding="utf-8"
        )
    print(json.dumps(result.summary, indent=2, sort_keys=True))
    return 0


def _cmd_pilot(args: argparse.Namespace) -> int:
    seeds = list(range(args.seed_start, args.seed_start + args.seeds))
    analysis = run_pilot(seeds, args.shocks, out=Path(args.out), receipts=args.receipts)
    if getattr(args, "sensitivity", False):
        from .pilot import run_sensitivity

        run_sensitivity(seeds[:4], [s for s in args.shocks if s != "price_shock"], out=Path(args.out))
    print(json.dumps({"n_runs": analysis["n_runs"], "contrasts": analysis["contrasts"]}, indent=2))
    return 0


def _cmd_verify(args: argparse.Namespace) -> int:
    code = 0
    for path in args.receipts:
        res = verify_receipt_file(path, reproduce=not args.no_reproduce)
        print(f"{'OK' if res.ok else 'FAIL'} {path}: ticks={res.ticks} max_residual={res.max_residual:.3e} reproduced={res.reproduced}")
        for problem in res.problems:
            print(f"  - {problem}")
        if not res.ok:
            code = 1
    return code


def _cmd_witness(args: argparse.Namespace) -> int:
    data = both_witnesses()
    if args.out:
        Path(args.out).write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
    for kind, w in data.items():
        print(f"== {kind} witness ==")
        for arm, a in w["arms"].items():
            print(f"  {arm}: {json.dumps({k: v for k, v in a.items() if k != 'decisions'})}")
    return 0


def _cmd_checks(args: argparse.Namespace) -> int:
    economy = AstraEconomy(args.arm, args.adversary, args.shock, args.seed)
    result = economy.run()
    conservation = independent_conservation(economy.ledger)
    solver = check_gate_on_instance([4, 4, 4], [4, 4, 4], ["a", "b", "c"], {}, 6)
    print(json.dumps({"conservation": conservation, "solver": solver, "summary": result.summary}, indent=2, default=str))
    return 0 if conservation["ok"] and solver["feasible"] and solver["maximal"] else 1


def _cmd_g3(args: argparse.Namespace) -> int:
    from .g3 import main as g3_main

    argv2 = ["--out", args.out, "--workers", str(args.workers)]
    if args.analyse_only:
        argv2.append("--analyse-only")
    return g3_main(argv2)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="astra-exp", description="ASTRA-EXP-1 experiment harness")
    sub = parser.add_subparsers(dest="command", required=True)

    p_run = sub.add_parser("run", help="run one economy")
    p_run.add_argument("--arm", choices=["S", "M", "A"], required=True)
    p_run.add_argument("--adversary", choices=["Ø", "R1", "R2"], required=True)
    p_run.add_argument("--shock", choices=["benign", "price_shock", "compound"], required=True)
    p_run.add_argument("--seed", type=int, default=1)
    p_run.add_argument("--out", default=None)
    p_run.set_defaults(func=_cmd_run)

    p_pilot = sub.add_parser("pilot", help="run the paired development pilot")
    p_pilot.add_argument("--seeds", type=int, default=12)
    p_pilot.add_argument("--seed-start", type=int, default=1)
    p_pilot.add_argument("--shocks", nargs="+", default=["benign", "compound"])
    p_pilot.add_argument("--out", default="results/pilot")
    p_pilot.add_argument("--receipts", choices=["seed1", "all", "none"], default="seed1")
    p_pilot.add_argument("--sensitivity", action="store_true")
    p_pilot.set_defaults(func=_cmd_pilot)

    p_verify = sub.add_parser("verify", help="verify run receipts offline")
    p_verify.add_argument("receipts", nargs="+")
    p_verify.add_argument("--no-reproduce", action="store_true")
    p_verify.set_defaults(func=_cmd_verify)

    p_wit = sub.add_parser("witness", help="print the micro-legal accumulation witness")
    p_wit.add_argument("--out", default=None)
    p_wit.set_defaults(func=_cmd_witness)

    p_chk = sub.add_parser("checks", help="independent conservation + tiny solver check")
    p_chk.add_argument("--arm", choices=["S", "M", "A"], default="A")
    p_chk.add_argument("--adversary", choices=["Ø", "R1", "R2"], default="R2")
    p_chk.add_argument("--shock", choices=["benign", "price_shock", "compound"], default="compound")
    p_chk.add_argument("--seed", type=int, default=1)
    p_chk.set_defaults(func=_cmd_checks)

    p_g3 = sub.add_parser("g3", help="run the G3 heuristic/ablation/held-out campaign")
    p_g3.add_argument("--out", default="results/g3")
    p_g3.add_argument("--workers", type=int, default=4)
    p_g3.add_argument("--analyse-only", action="store_true")
    p_g3.set_defaults(func=_cmd_g3)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
