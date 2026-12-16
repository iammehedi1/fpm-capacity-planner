#!/usr/bin/env python3
"""Independent Erlang C reference values in exact rational arithmetic.

Uses the textbook summation form, not the Erlang B recursion the TypeScript code uses:

    C(c, a) = (a^c / c!) * c/(c - a)  /  ( sum_{k=0}^{c-1} a^k/k!  +  (a^c / c!) * c/(c - a) )

with Fraction, so there is no rounding until the final float(). Writes JSON to stdout.
Run: python3 scripts/erlang_reference.py > test/fixtures/erlang-reference.json
"""
import json
from fractions import Fraction
from math import factorial

CASES = [
    # (workers c, offered load a as a decimal string)
    (1, "0.5"), (2, "1"), (2, "1.5"), (5, "4"), (8, "6.4"), (10, "9.5"),
    (11, "10"), (12, "10"), (13, "10"), (14, "10"), (20, "15"), (25, "24"),
    (32, "20.25"), (50, "45"), (64, "60"), (100, "90"), (100, "99"), (150, "120"),
]


def erlang_c(c: int, a: Fraction) -> Fraction:
    top = a**c / factorial(c) * Fraction(c) / (c - a)
    bottom = sum(a**k / factorial(k) for k in range(c)) + top
    return top / bottom


rows = []
for c, a_str in CASES:
    a = Fraction(a_str)
    rows.append({"workers": c, "load": float(a), "load_exact": a_str, "erlang_c": float(erlang_c(c, a))})
print(json.dumps({"method": "exact Fraction summation, scripts/erlang_reference.py", "cases": rows}, indent=2))
