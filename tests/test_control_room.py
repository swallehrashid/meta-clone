"""The control room: seconds scalper (lookahead vs blind), per-run decision interval, delay / lookahead rules, sessions that split
when conditions change, the commission setting, and the scorecard that judges every bot trade."""
import pytest
from starlette.testclient import TestClient

from bot.live import INGEST_MARGIN_MS, BotManager, min_delay_for
from bot.runner import BotRunner
from bot.scorecard import Scorecard, periods, totals
from bot.strategies import make_bot
from server.app import create_app
from tests.conftest import LIVE_END, T0, FakeClock
from tests.test_bot import PIP, S, cfg_, flat, hand
from tests.test_forward import rising_then_flat


def drive(eng, runner, t_from, t_to, step=15 * S):
    for t in range(T0 + t_from, T0 + t_to + 1, step):
        eng.advance_to(t)
        runner.step(t)


def scalper(**params):
    b = make_bot("scalper", params)
    b.interval_ms = 15 * S
    return b


# ============================================================================== the scalper
def test_with_lookahead_it_trades_only_the_rise_the_next_seconds_confirm():
    eng, _ = hand({"EURUSD": rising_then_flat()})
    r = BotRunner(cfg_(), eng, scalper(hold_s=15), ["EURUSD"], forward_s=15)
    drive(eng, r, 30 * S, 300 * S)
    deals = eng.history(100)
    assert deals and all(d["side"] == "buy" and d["peeked"] for d in deals)
    assert all(T0 + 100 * S <= d["open_ms"] < T0 + 180 * S for d in deals)        # nothing in the flat stretches
    assert all(d["net_pips"] > 0 for d in deals)


def test_it_closes_after_the_hold_and_can_reenter_in_the_same_decision():
    eng, _ = hand({"EURUSD": rising_then_flat()})
    r = BotRunner(cfg_(), eng, scalper(hold_s=15), ["EURUSD"], forward_s=15)
    drive(eng, r, 120 * S, 165 * S)
    opens = sorted(d["open_ms"] for d in eng.history(100)) + [p["open_ms"] for p in eng.positions_view()]
    assert len(opens) >= 3 and all(b - a == 15 * S for a, b in zip(opens, opens[1:]))   # back to back, every decision


def test_lookahead_stands_aside_when_the_window_is_cut_short():
    eng, _ = hand({"EURUSD": rising_then_flat()})
    r = BotRunner(cfg_(), eng, scalper(hold_s=15), ["EURUSD"], forward_s=15, forward_limit=lambda: T0 + 125 * S)
    drive(eng, r, 120 * S, 120 * S)
    assert not eng.positions_view() and not eng.history(10)


def test_blind_momentum_follows_the_last_seconds_and_fade_does_the_opposite():
    for signal, side in (("momentum", "buy"), ("fade", "sell")):
        eng, _ = hand({"EURUSD": rising_then_flat()})
        r = BotRunner(cfg_(), eng, scalper(hold_s=15, blind_signal=signal, lookback_s=15, min_move_pips=1.0), ["EURUSD"])
        drive(eng, r, 30 * S, 300 * S)
        deals = eng.history(100)
        assert deals and {d["side"] for d in deals} == {side} and not any(d["peeked"] for d in deals)


def test_commission_is_a_cost_the_lookahead_must_clear():
    cfg = cfg_()
    eng, _ = hand({"EURUSD": rising_then_flat()}, cfg)
    eng.commission_rt = 10.0                                       # $10 per lot round trip = 1 pip on EURUSD
    box = {}
    r = BotRunner(cfg, eng, make_bot("scalper", {}), ["EURUSD"])
    r.bot.decide = lambda ctx: box.update(c=ctx.cost_pips("EURUSD")) or []
    drive(eng, r, 60 * S, 60 * S)
    assert box["c"] == pytest.approx(1.0)
    # a 3-pip move in 15 s minus 1 pip spread minus 1 pip commission = 1 pip: a 1.5-pip minimum edge is not met
    eng2, _ = hand({"EURUSD": rising_then_flat()}, cfg)
    eng2.commission_rt = 10.0
    r2 = BotRunner(cfg, eng2, scalper(hold_s=15, min_edge_pips=1.5), ["EURUSD"], forward_s=15)
    drive(eng2, r2, 30 * S, 300 * S)
    assert not eng2.history(10)


# ============================================================================== the live manager
def test_interval_sessions_and_the_delay_rule_for_lookahead():
    cfg = cfg_()
    eng, _ = hand({"EURUSD": rising_then_flat()}, cfg)
    clock = FakeClock(T0 + 60 * S)
    eng.set_delay(15)
    m = BotManager(cfg, eng, clock)
    assert min_delay_for(15) == 15 + INGEST_MARGIN_MS / 1000
    with pytest.raises(ValueError, match="needs a delay of at least 17s"):
        m.start("scalper", {"hold_s": 15}, ["EURUSD"], now_ms=clock.t, forward_s=15, interval_s=15)
    with pytest.raises(ValueError, match="between"):
        m.start("scalper", {}, ["EURUSD"], now_ms=clock.t, interval_s=0.5)
    eng.set_delay(20)
    st = m.start("scalper", {"hold_s": 15}, ["EURUSD"], now_ms=clock.t, forward_s=15, interval_s=15)
    assert st["running"] and st["bot"]["interval_s"] == 15 and m.runner.bot.interval_ms == 15_000
    assert [s["stopped_ms"] for s in m.sessions()] == [None]
    eng.set_delay(30)
    m.on_settings_change()                                         # the delay changed while running: a new session
    ss = m.sessions()
    assert len(ss) == 2 and ss[0]["stopped_ms"] is None and ss[0]["delay_s"] == 30 and ss[1]["end_reason"] == "settings changed"
    m.stop()
    assert all(s["stopped_ms"] is not None for s in m.sessions())
    m.after_reset()
    assert m.sessions() == []


def test_a_restart_resumes_the_interval_and_keeps_the_open_session():
    cfg = cfg_()
    eng, _ = hand({"EURUSD": flat()}, cfg)
    eng.set_delay(20)
    clock = FakeClock(T0 + 60 * S)
    m = BotManager(cfg, eng, clock)
    m.start("scalper", {"blind_signal": "random"}, ["EURUSD"], now_ms=clock.t, interval_s=10)
    sid = m.sessions()[0]["id"]
    m2 = BotManager(cfg, eng, clock)                               # the server restarted
    assert m2.runner.bot.interval_ms == 10_000 and [s["id"] for s in m2.sessions()] == [sid] and m2.sessions()[0]["stopped_ms"] is None


# ============================================================================== the scorecard
def test_scorecard_judges_lookahead_trades_as_agreed_and_a_fade_of_a_rise_as_wrong():
    cfg = cfg_()
    for fwd, params, expect_right, expect_la in ((15, {"hold_s": 15}, True, "agree"),
                                                  (0, {"hold_s": 15, "blind_signal": "fade", "lookback_s": 15, "min_move_pips": 1.0}, False, "opposite")):
        eng, _ = hand({"EURUSD": rising_then_flat()}, cfg)
        r = BotRunner(cfg, eng, scalper(**params), ["EURUSD"], forward_s=fwd)
        drive(eng, r, 30 * S, 300 * S)
        sc = Scorecard(cfg, eng)
        session = {"id": 1, "started_ms": T0, "stopped_ms": None, "config": {"params": {"hold_s": 15, "min_edge_pips": 0.2}}}
        rows = sc.trades(session)
        assert rows and all(x["right"] is expect_right for x in rows)
        assert all(x["peeked"] is bool(fwd) and x["duration_s"] > 0 for x in rows)
        verdicts = {x["lookahead"] for x in rows}
        assert expect_la in verdicts and verdicts <= {expect_la, "none"}       # 'none': a trade as the rise ended, the next seconds flat
        t = totals(rows)
        assert t["trades"] == len(rows) and t["right_pct"] == (100.0 if expect_right else 0.0)


def test_lookahead_verdict_waits_until_the_whole_window_is_on_the_chart():
    cfg = cfg_()
    eng, _ = hand({"EURUSD": rising_then_flat()}, cfg)
    r = BotRunner(cfg, eng, scalper(hold_s=15), ["EURUSD"], forward_s=15)
    drive(eng, r, 120 * S, 135 * S)
    sc = Scorecard(cfg, eng)
    d = eng.history(1)[0]
    early = sc.judge(d, hold_s=60, min_edge=0.2, cutoff=d["open_ms"] + 30 * S)      # a 60 s window is not finished yet
    assert early["lookahead"] is None
    assert sc.judge(d, hold_s=60, min_edge=0.2, cutoff=d["open_ms"] + 60 * S)["lookahead"] == "agree"


def test_periods_are_consecutive_and_keep_a_running_total():
    row = lambda t, net: {"open_ms": t, "net": net, "net_pips": net, "side": "buy", "right": net > 0, "lookahead": None}
    m = 15 * 60_000
    ps = periods([row(0, 1.0), row(60_000, -0.5), row(2 * m + 5, 2.0)], 15)
    assert [p["start_ms"] for p in ps] == [0, m, 2 * m]
    assert [p["trades"] for p in ps] == [2, 0, 1]                  # the quiet period in between is reported too
    assert [p["cum_usd"] for p in ps] == [0.5, 0.5, 2.5]
    assert ps[0]["win_pct"] == 50.0 and ps[1]["win_pct"] is None


# ============================================================================== the API
def test_api_commission_setting_live_start_with_interval_and_the_scorecard(tick_db):
    clock = FakeClock(LIVE_END)
    with TestClient(create_app(cfg_(), tick_db, clock, web_dist=None, clock_interval=3600)) as c:
        st = c.app.state
        r = c.put("/api/admin/terminal", json={"commission_per_lot": 7.0, "delay_s": 20})
        assert r.status_code == 200 and r.json()["commission_per_lot"] == 7.0 and st.engine.commission_rt == 7.0
        assert c.put("/api/admin/terminal", json={"commission_per_lot": -1}).status_code == 400
        bad = c.post("/api/admin/lab/live", json={"bot": "scalper", "symbols": ["EURUSD"], "forward_s": 30, "interval_s": 15})
        assert bad.status_code == 400 and "needs a delay" in bad.json()["detail"]
        ok = c.post("/api/admin/lab/live", json={"bot": "scalper", "params": {"blind_signal": "random", "p_enter": 1.0},
                                                  "symbols": ["EURUSD"], "interval_s": 15})
        assert ok.status_code == 200 and ok.json()["bot"]["interval_s"] == 15
        for _ in range(12):
            clock.t += 15_000
            st.bots.heartbeat(clock.t)
        sc = c.get("/api/admin/lab/live/scorecard", params={"minutes": 5}).json()
        assert len(sc["sessions"]) == 1 and sc["session"]["config"]["interval_s"] == 15 and sc["now"]["commission_per_lot"] == 7.0
        assert sc["session"]["totals"]["trades"] >= 1 and sc["session"]["periods"]
        assert c.put("/api/admin/terminal", json={"delay_s": 30}).status_code == 200
        assert len(c.get("/api/admin/lab/live/scorecard").json()["sessions"]) == 2        # the delay change opened a new session
        assert c.get("/api/admin/lab/live/scorecard", params={"minutes": 0}).status_code == 400
