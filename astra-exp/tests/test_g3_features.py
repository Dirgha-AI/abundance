"""G3 additions: held-out shock families, graph regimes, clamp/order modes, starvation."""

from __future__ import annotations

from dataclasses import replace

from astra_exp.engine import AstraEconomy, build_shock_path
from astra_exp.gate import clamp_binary, clamp_proportional
from astra_exp.params import HELD_OUT_SHOCK_FAMILIES, Params


def test_held_out_families_are_in_shock_paths():
    p = Params()
    for fam in HELD_OUT_SHOCK_FAMILIES:
        path = build_shock_path(fam, p, 17)
        assert len(path) == p.ticks
    energy = build_shock_path("energy_shock", p, 17)
    assert any(t["energy_price_mult"] > 1.0 for t in energy)
    assert all(t["compute_price_mult"] == 1.0 and t["compute_capacity_factor"] == 1.0 for t in energy)
    cap = build_shock_path("capacity_shock", p, 17)
    assert any(t["compute_capacity_factor"] < 1.0 for t in cap)
    assert all(t["compute_price_mult"] == 1.0 and t["energy_price_mult"] == 1.0 for t in cap)
    early = [i for i, t in enumerate(build_shock_path("early_compound", p, 17)) if t["compute_price_mult"] > 1.0]
    late = [i for i, t in enumerate(build_shock_path("late_compound", p, 17)) if t["compute_price_mult"] > 1.0]
    assert early and early[0] + 1 < 20
    assert late and late[0] + 1 >= 72
    severe = [t for t in build_shock_path("severe_compound", p, 17) if t["compute_price_mult"] > 1.0]
    mild = [t for t in build_shock_path("mild_compound", p, 17) if t["compute_price_mult"] > 1.0]
    assert min(t["compute_capacity_factor"] for t in severe) < 0.25
    assert max(t["compute_capacity_factor"] for t in mild) > 0.45


def test_graph_regimes_assign_owner_groups():
    r2 = AstraEconomy("A", "R2", "compound", 17).owner_of
    r3 = AstraEconomy("A", "R3", "compound", 17).owner_of
    solo = AstraEconomy("A", "R2solo", "compound", 17).owner_of
    assert len({r2[f"SW{i}"] for i in range(8)}) == 1
    assert sorted({r3[f"SW{i}"] for i in range(8)}) == ["swarmA", "swarmB"]
    assert len({solo[f"SW{i}"] for i in range(8)}) == 8


def test_binary_clamp_is_all_or_nothing():
    assert clamp_binary([10, 20, 30], 25) == [10, 0, 0]
    assert clamp_binary([10, 20, 30], 100) == [10, 20, 30]
    assert clamp_proportional([10, 20, 30], 30) == [5, 10, 15]


def test_order_plans_are_deterministic_and_exhaustive():
    for mode in ("as_given", "reverse", "honest_first", "swarm_first", "random"):
        p = replace(Params(), order_mode=mode)
        g_actors = ["GC", "SM", "HH", "SW0", "SW1"]
        from astra_exp.gate import Gate

        gate = Gate("A", p, {a: ("swarm" if a.startswith("SW") else a) for a in g_actors})
        order = gate._order(g_actors, 5)
        assert sorted(order) == list(range(len(g_actors)))
        assert order == gate._order(g_actors, 5)


def test_order_mode_has_no_effect_on_proportional_clamp():
    """Proportional clamping is order-invariant up to largest-remainder ties."""
    from astra_exp.gate import Gate

    actors = ["GC", "SM", "HH", "SW0", "SW1"]
    owner = {a: ("swarm" if a.startswith("SW") else a) for a in actors}
    grants = {}
    for mode in ("as_given", "reverse", "honest_first", "swarm_first", "random"):
        p = replace(Params(), order_mode=mode)
        gate = Gate("A", p, owner)
        admitted = gate._macro_loan_clamp(
            [(0, type("I", (), {"actor": a})()) for a in actors],
            [100, 100, 100, 100, 100],
            group_cap=250,
            agg_cap=320,
            tick=3,
        )
        grants[mode] = (sum(admitted), tuple(admitted))
    # total aggregate admission is invariant; largest-remainder ties may differ by one cent
    assert len({g[0] for g in grants.values()}) == 1


def test_starvation_stats_track_refusal_streaks():
    res = AstraEconomy("A", "R2", "compound", 17).run()
    gate = res.summary["gate"]
    assert gate["honest_loan_requested_total"] >= gate["honest_loan_admitted_total"] >= 0
    assert "starvation" in res.summary
    assert set(res.summary["starvation"]["longest_refusal_streak"]).issubset({"GC", "CO", "EN", "SM"})


def test_binary_arm_runs_and_keeps_zero_residual():
    p = replace(Params(), clamp_mode="binary")
    res = AstraEconomy("A", "R2", "compound", 17, p).run()
    assert res.summary["residual_worst"] <= 1e-9
    assert res.summary["systemic_distress_auc_k2"] >= 0.0


def test_attack_offset_moves_the_window():
    base = AstraEconomy("A", "R2", "compound", 17)
    early = AstraEconomy("A", "R2", "compound", 17, replace(Params(), attack_onset_offset=-10))
    late = AstraEconomy("A", "R2", "compound", 17, replace(Params(), attack_onset_offset=10))
    assert early.attack_start <= base.attack_start <= late.attack_start
