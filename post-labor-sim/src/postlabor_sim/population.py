"""Deterministic small synthetic population.

Twelve households with a skill, an AI-exposure score, a displacement rank and
an opening money balance, all drawn from a seeded ``random.Random`` so the
same seed always produces the same population. This is a synthetic fixture,
not a sample of any real population.
"""

from __future__ import annotations

import random
from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class Household:
    id: str
    skill: float
    exposure: float
    displacement_rank: float
    initial_money: float
    initial_bonds: float = 0.0

    def as_dict(self) -> dict:
        return asdict(self)


def build_population(n: int, seed: int) -> list[Household]:
    if n < 1:
        raise ValueError("population must be at least 1")
    rng = random.Random(seed)
    households: list[Household] = []
    for i in range(n):
        skill = round(0.30 + 0.70 * rng.random(), 6)
        exposure = round(0.20 + 0.80 * rng.random(), 6)
        rank = round(rng.random(), 6)
        initial_money = round(3000.0 + 6000.0 * rng.random(), 2)
        households.append(
            Household(
                id=f"hh_{i:02d}",
                skill=skill,
                exposure=exposure,
                displacement_rank=rank,
                initial_money=initial_money,
            )
        )
    return households
