"""Command line entry point for post-labor-sim."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import VERSION_LABEL
from .engine import RunConfig, run_simulation
from .regimes import REGIME_KEYS, get_regime
from .report import json_report, markdown_report
from .verify import verify_receipt_file


def _cmd_run(args: argparse.Namespace) -> int:
    keys = list(REGIME_KEYS) if args.regime == "all" else [args.regime]
    get_regime(keys[0])  # validate early

    out_dir = Path(args.out)
    receipts_dir = out_dir / "receipts"
    receipts_dir.mkdir(parents=True, exist_ok=True)

    summaries = []
    max_residual = 0.0
    for key in keys:
        config = RunConfig(
            regime=key,
            seed=args.seed,
            ticks=args.ticks,
            population=args.population,
        )
        result = run_simulation(config)
        receipt_path = receipts_dir / f"{key}.json"
        receipt_path.write_text(
            json.dumps(result.receipt, indent=2, sort_keys=True, allow_nan=False) + "\n",
            encoding="utf-8",
        )
        summaries.append(result.summary)
        max_residual = max(max_residual, result.summary["max_residual"])

    meta = {
        "seed": args.seed,
        "ticks": args.ticks,
        "population": args.population,
        "regimes": keys,
        "max_residual": max_residual,
    }
    md_path = out_dir / "report.md"
    md_path.write_text(markdown_report(summaries, meta), encoding="utf-8")
    json_path = out_dir / "report.json"
    json_path.write_text(json_report(summaries, meta), encoding="utf-8")

    print(f"wrote {md_path}, {json_path} and {len(keys)} receipt(s) in {receipts_dir}")
    print(f"max accounting residual: {max_residual:.3e}")
    if max_residual > RunConfig().tolerance:
        print("ERROR: accounting residual exceeded tolerance", file=sys.stderr)
        return 1
    return 0


def _cmd_verify(args: argparse.Namespace) -> int:
    exit_code = 0
    for path in args.receipts:
        result = verify_receipt_file(path, reproduce=not args.no_reproduce)
        status = "OK" if result.ok else "FAIL"
        print(
            f"{status} {path}: ticks={result.ticks} "
            f"max_residual={result.max_residual:.3e} reproduced={result.reproduced}"
        )
        for problem in result.problems:
            print(f"  - {problem}", file=sys.stderr)
        if not result.ok:
            exit_code = 1
    return exit_code


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="postlabor-sim",
        description=f"Deterministic SFC ledger and five-regime scaffold ({VERSION_LABEL}).",
    )
    parser.add_argument("--version", action="version", version=VERSION_LABEL)
    sub = parser.add_subparsers(dest="command", required=True)

    run = sub.add_parser("run", help="run one or all regimes and write reports + receipts")
    run.add_argument("--regime", default="all", choices=("all",) + REGIME_KEYS)
    run.add_argument("--seed", type=int, default=20261230)
    run.add_argument("--ticks", type=int, default=60)
    run.add_argument("--population", type=int, default=12)
    run.add_argument("--out", default="results")
    run.set_defaults(func=_cmd_run)

    verify = sub.add_parser("verify", help="verify BLAKE3 run receipt(s)")
    verify.add_argument("receipts", nargs="+")
    verify.add_argument("--no-reproduce", action="store_true")
    verify.set_defaults(func=_cmd_verify)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
