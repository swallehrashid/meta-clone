"""Scorecard for the bot running on the terminal: how often its trades were right, per session and per period of chart time.

Every closed bot trade is judged three ways:
  win        net P&L > 0, after spread and commission
  right      the mid price moved the trade's way between its open and its close (costs ignored)
  lookahead  what the lookahead rule (`teacher_signal` over the next `hold_s` seconds, same costs and min edge) would have done at
             that moment: 'agree' (same side), 'opposite', or 'none' (no move big enough to pay the costs).
             For a lookahead session this is ~always 'agree' (it IS the rule); for a blind session it is the interesting number.

Trades are grouped by session (one bot under one set of conditions - see bot/live.py) and, inside a session, into periods of N
minutes of chart time (by the minute the trade opened).

Nothing here is ahead of the terminal: ticks are read through DataView with the cutoff at the paper account's clock (the chart
time), and a trade's lookahead judgement waits until its whole window is on the chart.
"""
from __future__ import annotations

import threading
from typing import Dict, List, Optional, Tuple

from bot.interface import ForwardView, Quote
from bot.strategies.forward_teacher import teacher_signal
from core.config import Config
from core.dataview import DataView
from core.pips import pip_size
from engine.account import Engine

DEFAULT_MIN_EDGE = 0.2


def _pct(n: int, d: int) -> Optional[float]:
    return n / d * 100 if d else None


def totals(rows: List[dict]) -> dict:
    """Aggregate judged trades (from `Scorecard.trades`)."""
    n = len(rows)
    wins = sum(1 for r in rows if r["net"] > 0)
    right = sum(1 for r in rows if r["right"])
    judged = [r for r in rows if r["lookahead"] is not None]
    agree = sum(1 for r in judged if r["lookahead"] == "agree")
    opposite = sum(1 for r in judged if r["lookahead"] == "opposite")
    net = sum(r["net"] for r in rows)
    pips = sum(r["net_pips"] for r in rows)
    return {"trades": n, "wins": wins, "win_pct": _pct(wins, n), "right": right, "right_pct": _pct(right, n),
            "judged": len(judged), "agree": agree, "agree_pct": _pct(agree, len(judged)), "opposite": opposite,
            "none": len(judged) - agree - opposite, "net_usd": net, "net_pips": pips, "avg_net_pips": pips / n if n else None,
            "buys": sum(1 for r in rows if r["side"] == "buy"), "sells": sum(1 for r in rows if r["side"] == "sell")}


def periods(rows: List[dict], minutes: int) -> List[dict]:
    """Trades grouped into consecutive `minutes`-long periods of chart time (aligned to the clock), oldest first, with the running
    total. Periods without trades inside the session's span are included (a quiet 15 minutes is a result too)."""
    if not rows:
        return []
    m = max(1, int(minutes)) * 60_000
    groups: Dict[int, List[dict]] = {}
    for r in rows:
        groups.setdefault(r["open_ms"] // m * m, []).append(r)
    out, cum = [], 0.0
    first, last = min(groups), max(groups)
    for start in range(first, last + 1, m):
        g = groups.get(start, [])
        t = totals(g)
        cum += t["net_usd"]
        out.append({"start_ms": start, "end_ms": start + m, **t, "cum_usd": cum})
    return out


class Scorecard:
    def __init__(self, cfg: Config, engine: Engine):
        self.cfg, self.engine = cfg, engine
        self._cache: Dict[Tuple[int, int, int, int, float], dict] = {}
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ one trade
    def _mid_at(self, sym: str, t_ms: int) -> Optional[float]:
        tk = DataView(self.engine.conn, sym, t_ms).last_tick()
        return None if tk is None else (tk[2] + tk[3]) / 2

    def judge(self, d: dict, hold_s: float, min_edge: float, cutoff: int) -> dict:
        """One closed deal, judged as of chart time `cutoff`. Cached once the lookahead verdict is known."""
        key = (d["id"], d["open_ms"], d["close_ms"], int(hold_s * 1000), float(min_edge))
        hit = self._cache.get(key)
        if hit is not None:
            return hit
        sym = d["symbol"]
        pip = pip_size(self.engine._digits(sym))
        m0, m1 = self._mid_at(sym, d["open_ms"]), self._mid_at(sym, min(d["close_ms"], cutoff))
        sgn = 1 if d["side"] == "buy" else -1
        move = (m1 - m0) / pip * sgn if m0 is not None and m1 is not None else 0.0
        out = {"id": d["id"], "symbol": sym, "side": d["side"], "volume": d["volume"], "open_ms": d["open_ms"], "close_ms": d["close_ms"],
               "open_price": d["open_price"], "close_price": d["close_price"], "net": d["net"], "net_pips": d["net_pips"],
               "pips": d["pips"], "reason": "time" if d["reason"] == "manual" else d["reason"],     # a bot's own close = its time exit
               "peeked": bool(d["peeked"]), "duration_s": d["duration_s"],
               "mid_move_pips": move, "right": move > 0, "lookahead": None, "lookahead_net_pips": None}
        end = d["open_ms"] + int(hold_s * 1000)
        if end <= cutoff:                                   # the whole window is on the chart: judge it
            view = DataView(self.engine.conn, sym, end)
            tk = view.with_cutoff(d["open_ms"]).last_tick()
            if tk is not None:
                q = Quote(tk[0], tk[2], tk[3], (tk[3] - tk[2]) / pip)
                fwd = ForwardView(view.ticks(d["open_ms"] + 1, end), self.cfg.candles.price_side, d["open_ms"], int(hold_s), True)
                vol = d["volume"] or 0.0
                comm_pips = (d["pips"] - d["net_pips"]) if vol else 0.0        # this trade's commission, in pips
                sig = teacher_signal(q, fwd, pip, hold_s, min_edge, 0.0, 0.0, max(0.0, comm_pips))
                out["lookahead"] = "none" if sig is None else ("agree" if sig["side"] == d["side"] else "opposite")
                out["lookahead_net_pips"] = None if sig is None else sig["net_pips"]
            else:
                out["lookahead"] = "none"
            with self._lock:
                if len(self._cache) > 50_000:
                    self._cache.clear()
                self._cache[key] = out
        return out

    # ------------------------------------------------------------------ sessions
    @staticmethod
    def _rule(session: dict) -> Tuple[float, float]:
        p = (session.get("config") or {}).get("params") or {}
        return float(p.get("hold_s") or 15), float(p.get("min_edge_pips", DEFAULT_MIN_EDGE))

    def trades(self, session: dict) -> List[dict]:
        hold, edge = self._rule(session)
        cutoff = self.engine.t_engine
        deals = self.engine.deals_between(session["started_ms"], session["stopped_ms"], source="bot")
        with self.engine.lock:
            return [self.judge(d, hold, edge, cutoff) for d in deals]

    def open_positions(self) -> List[dict]:
        return [p for p in self.engine.positions_view() if p["source"] == "bot"]

    def summary(self, session: dict) -> dict:
        return {**session, "totals": totals(self.trades(session))}

    def detail(self, session: dict, minutes: int, last_n: int = 60) -> dict:
        rows = self.trades(session)
        live = session["stopped_ms"] is None
        open_pos = self.open_positions() if live else []
        return {**session, "totals": totals(rows), "periods": periods(rows, minutes), "period_minutes": minutes,
                "trades": rows[-last_n:][::-1], "open_positions": open_pos,
                "unrealized_usd": sum(p.get("profit") or 0.0 for p in open_pos),
                "curve": [{"t_ms": r["close_ms"], "cum_usd": c} for r, c in zip(rows, _cumsum([r["net"] for r in rows]))]}


def _cumsum(xs: List[float]) -> List[float]:
    out, s = [], 0.0
    for x in xs:
        s += x
        out.append(s)
    return out
