"""Seconds scalper: the same bot with or without LOOKAHEAD, so the two can be compared like for like.

Every decision (the run's grid, e.g. every 15 s) it holds at most one position per pair, for `hold_s` seconds.

  * Lookahead ON (the run has forward data): it trades only what the next `hold_s` seconds confirm - the teacher's rule
    (`teacher_signal`): take the side whose outcome at the end of the window beats spread + commission by `min_edge_pips`,
    otherwise stand aside. Its trades are tagged peeked. This shows what knowing the next seconds is worth, and how often a
    known move is even big enough to pay the costs.
  * Lookahead OFF (blind): the same entries, exits and size, but the side comes from its own blind signal:
      momentum - follow the mid-price move of the last `lookback_s` seconds (if at least `min_move_pips`)
      fade     - the opposite
      random   - a seeded coin flip (the null benchmark: it should lose about the costs)
    The scorecard then measures how often its trades were right and whether the lookahead would have agreed.

Exits: after `hold_s` (rounded up to the decision grid), or earlier at the take-profit / stop. With lookahead the levels come from
the window (TP at `tp_fraction` of the best move, stop just beyond the worst), so it never sees its stop; blind, `sl_pips` /
`tp_pips` (0 = none).
"""
from __future__ import annotations

from typing import List, Optional

from bot.interface import Action, Bot, Close, Context, Open, ParamSpec, stable_random
from bot.strategies.forward_teacher import teacher_signal


class ScalperBot(Bot):
    name = "scalper"
    interval_ms = 15_000
    description = ("Seconds scalper. Lookahead on: trades only what the next hold_s seconds confirm (tagged peeked). Lookahead off: "
                   "same trades, its own blind signal (momentum / fade / random). Compare the two in the scorecard.")
    PARAMS = {
        "volume": ParamSpec("float", 0.1, min=0.01, max=5.0, help="lots per trade"),
        "hold_s": ParamSpec("int", 15, min=1, max=3600, help="close after this many seconds (and how far the lookahead judges a trade)"),
        "min_edge_pips": ParamSpec("float", 0.2, min=0.0, max=100.0, help="lookahead: only trade moves that pay at least this after spread + commission"),
        "tp_fraction": ParamSpec("float", 0.0, min=0.0, max=1.0, help="lookahead: take profit at this share of the best move in the window (0 = hold to the end)"),
        "sl_buffer_pips": ParamSpec("float", 1.0, min=0.0, max=50.0, help="lookahead: stop = worst move in the window + this"),
        "blind_signal": ParamSpec("choice", "momentum", choices=("momentum", "fade", "random"), help="blind: where the side comes from"),
        "lookback_s": ParamSpec("int", 15, min=1, max=3600, help="blind momentum / fade: measure the move over the last N seconds"),
        "min_move_pips": ParamSpec("float", 0.3, min=0.0, max=100.0, help="blind momentum / fade: ignore smaller moves"),
        "p_enter": ParamSpec("float", 0.5, min=0.0, max=1.0, help="blind random: chance of entering at each decision"),
        "sl_pips": ParamSpec("float", 0.0, min=0.0, max=500.0, help="blind: stop loss in pips (0 = none)"),
        "tp_pips": ParamSpec("float", 0.0, min=0.0, max=500.0, help="blind: take profit in pips (0 = none)"),
        "max_spread_pips": ParamSpec("float", 0.0, min=0.0, max=50.0, help="skip entries when the spread is wider (0 = no limit)"),
        "seed": ParamSpec("int", 1, min=0, max=10**9, help="blind random: seed"),
    }

    def decide(self, ctx: Context) -> List[Action]:
        p = self.params
        out: List[Action] = []
        for sym in ctx.symbols:
            mine = ctx.my_positions(sym)
            closing = {pos.id for pos in mine if ctx.t_ms - pos.open_ms >= p["hold_s"] * 1000 - 1}
            out += [Close(i) for i in sorted(closing)]
            if any(pos.id not in closing for pos in mine) or any(o.symbol == sym for o in ctx.orders):
                continue                                           # still holding: one position per pair
            q = ctx.quote(sym)
            if q is None or ctx.t_ms - q.t_ms > 60_000:
                continue
            if p["max_spread_pips"] and q.spread_pips > p["max_spread_pips"]:
                continue
            fwd = ctx.forward(sym)
            if ctx.forward_s:                                      # lookahead run: only what the window confirms
                if fwd is None or not fwd.complete or fwd.horizon_s < p["hold_s"]:
                    continue                                       # window cut short (delay too small, market closing): stand aside
                sig = teacher_signal(q, fwd, ctx.pip(sym), p["hold_s"], p["min_edge_pips"], p["tp_fraction"], p["sl_buffer_pips"],
                                     ctx.cost_pips(sym))
                if sig:
                    out.append(Open(sym, sig["side"], p["volume"], sl_pips=sig["sl_pips"], tp_pips=sig["tp_pips"],
                                    comment=f"lookahead {sig['net_pips']:+.1f}p"))
                continue
            side = self._blind_side(ctx, sym)
            if side:
                out.append(Open(sym, side, p["volume"], sl_pips=p["sl_pips"] or None, tp_pips=p["tp_pips"] or None,
                                comment=f"blind {p['blind_signal']}"))
        return out

    def _blind_side(self, ctx: Context, sym: str) -> Optional[str]:
        p = self.params
        if p["blind_signal"] == "random":
            rng = stable_random(p["seed"], sym, ctx.t_ms)
            if rng.random() >= p["p_enter"]:
                return None
            return "buy" if rng.random() < 0.5 else "sell"
        rows = ctx.view(sym).ticks(ctx.t_ms - p["lookback_s"] * 1000, ctx.t_ms)
        if len(rows) < 2:
            return None
        move = ((rows[-1][2] + rows[-1][3]) - (rows[0][2] + rows[0][3])) / 2 / ctx.pip(sym)
        if abs(move) < max(p["min_move_pips"], 1e-9):
            return None
        side = "buy" if move > 0 else "sell"
        if p["blind_signal"] == "fade":
            side = "sell" if side == "buy" else "buy"
        return side
