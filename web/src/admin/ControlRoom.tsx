import { useEffect, useMemo, useState } from 'react'
import { getAdminTerminal, putAdminTerminal, type TerminalSettings } from '../lib/api'
import { defaultsOf, parseParams, type BotInfo, type ParamText } from '../lib/bot'
import { formatDelay, parseDelay } from '../lib/time'
import { ParamForm, usePoll } from './BotLab'
import {
  AuthError, labBots, labLive, labScorecard, labStartLive, labStopLive,
  type Judged, type LiveStatus, type ModelRow, type Period, type SessionDetail, type SessionRow, type Totals,
} from './adminApi'

/** The control room: one page that drives everything the terminal does - how far behind it runs, the commission, which bot trades on
 *  it, how often, and how far ahead it may see - and scores the result per session and per period. The terminal at `/` keeps running
 *  and simply follows. */

const DELAYS = [0, 5, 10, 15, 20, 30, 60, 300]
const MINUTES = [5, 15, 30, 60]
const KEY_PARAMS = ['volume', 'hold_s', 'blind_signal', 'min_edge_pips']

const n = (x: number | null | undefined, d = 1, sign = false) => (x === null || x === undefined || !isFinite(x) ? '–' : `${sign && x > 0 ? '+' : ''}${x.toFixed(d)}`)
const pct = (x: number | null | undefined) => (x === null || x === undefined ? '–' : `${x.toFixed(0)}%`)
const usd = (x: number | null | undefined, sign = true) => (x === null || x === undefined ? '–' : `${x < 0 ? '−' : sign && x > 0 ? '+' : ''}$${Math.abs(x).toFixed(2)}`)
const pol = (x: number | null | undefined) => (x === null || x === undefined || x === 0 ? '' : x > 0 ? 'pos' : 'neg')
const delayLabel = (s: number) => (s === 0 ? 'Live' : formatDelay(s))
const clock = (ms: number, tz: string, sec = true) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) }).format(ms)
const day = (ms: number, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: 'short' }).format(ms)

export function ControlRoom({ onAuth }: { onAuth: () => void }) {
  const [meta] = usePoll(labBots, 30000, onAuth)
  const [live, reloadLive] = usePoll<LiveStatus>(labLive, 2000, onAuth)
  const [term, setTerm] = useState<TerminalSettings | null>(null)
  const loadTerm = () => getAdminTerminal().then(setTerm).catch((e) => { if (e instanceof AuthError || /401/.test(String(e))) onAuth() })
  useEffect(() => { loadTerm(); const id = setInterval(loadTerm, 10000); return () => clearInterval(id) }, [])     // eslint-disable-line react-hooks/exhaustive-deps
  const [sel, setSel] = useState<number | null>(null)              // null = the newest session
  const [minutes, setMinutes] = useState(15)
  const [sc, reloadSc] = usePoll(() => labScorecard(sel, minutes), 2000, onAuth, [sel, minutes])
  if (!meta || !term) return <div className="panel dim">Loading…</div>
  const tz = term.tz
  const refresh = () => { reloadLive(); reloadSc(); loadTerm() }

  return (
    <div className="panel wide" data-testid="control-room">
      <StatusStrip live={live} term={term} sc={sc?.now ?? null} tz={tz} />
      <div className="cr-grid">
        <div className="cr-col">
          <FeedCard term={term} onSaved={(t) => { setTerm(t); refresh() }} />
          <BotCard meta={meta} live={live} delay={term.delay_s} onChanged={() => { setSel(null); refresh() }} onDelay={async (d) => { setTerm(await putAdminTerminal({ delay_s: d })); refresh() }} />
        </div>
        <div className="cr-col">
          {sc?.session ? <SessionCard s={sc.session} tz={tz} minutes={minutes} setMinutes={setMinutes} isLatest={sel === null || sc.sessions[0]?.id === sc.session.id} />
            : <section className="card"><h3>Scorecard</h3><p className="dim small">No bot sessions yet. Start a bot on the left; every trade it takes is scored here as it closes.</p></section>}
          {sc && sc.sessions.length > 0 && <SessionsCard rows={sc.sessions} sel={sc.session?.id ?? null} onSel={setSel} tz={tz} />}
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------------------------------------ status
function StatusStrip({ live, term, sc, tz }: { live: LiveStatus | null; term: TerminalSettings; sc: { t_engine_ms: number; account: { balance: number; equity: number; unrealized: number } } | null; tz: string }) {
  const b = live?.bot
  return (
    <div className="strip" data-testid="status-strip">
      {live?.running && b ? <span className="pill on">● {b.name}</span> : live?.halted ? <span className="pill bad">halted</span> : <span className="pill">bot stopped</span>}
      {live?.running && b && (b.forward_s ? <span className="tag peek">LOOKAHEAD {b.forward_s}s</span> : <span className="tag">BLIND</span>)}
      {live?.running && b?.interval_s ? <span className="dim">every {b.interval_s}s</span> : null}
      <span className="sep" />
      <span>Delay <b>{delayLabel(term.delay_s)}</b></span>
      <span>Commission <b>${term.commission_per_lot}</b>/lot</span>
      {sc && sc.t_engine_ms > 0 && <span>Chart time <b>{clock(sc.t_engine_ms, tz)}</b></span>}
      {sc && <span>Equity <b>{usd(sc.account.equity, false)}</b> <span className={pol(sc.account.unrealized)}>({usd(sc.account.unrealized)} open)</span></span>}
    </div>
  )
}

// ------------------------------------------------------------------------------------------------ feed: delay + commission
function FeedCard({ term, onSaved }: { term: TerminalSettings; onSaved: (t: TerminalSettings) => void }) {
  const [custom, setCustom] = useState('')
  const [comm, setComm] = useState(String(term.commission_per_lot))
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null)
  useEffect(() => { setComm(String(term.commission_per_lot)) }, [term.commission_per_lot])
  const save = async (patch: Partial<TerminalSettings>, what: string) => {
    try { onSaved(await putAdminTerminal(patch)); setMsg({ text: `${what} applied — the terminal follows within seconds.` }) } catch (e) { setMsg({ text: (e as Error).message, bad: true }) }
  }
  const cd = parseDelay(custom, term.delay.min, term.delay.max)
  return (
    <section className="card" data-testid="feed-card">
      <h3>Market feed</h3>
      <div className="lbl">Delay — how far behind real time the terminal (chart, quotes, paper account) runs</div>
      <div className="row">
        <div className="seg">{DELAYS.map((d) => <button key={d} className={term.delay_s === d ? 'on' : ''} onClick={() => save({ delay_s: d }, `Delay ${delayLabel(d)}`)} data-testid={`delay-${d}`}>{delayLabel(d)}</button>)}</div>
        <input className="w80" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="45s, 2m" aria-label="Custom delay" />
        <button disabled={cd === null} onClick={() => { if (cd !== null) { save({ delay_s: cd }, `Delay ${delayLabel(cd)}`); setCustom('') } }}>Set</button>
      </div>
      <p className="hint">{term.delay_s === 0 ? 'Live: the terminal shows real time. Nothing is hidden, so lookahead is impossible — this is the real-world (forward test) condition.'
        : `The terminal is ${delayLabel(term.delay_s)} behind. A bot with lookahead can see up to ${Math.max(0, term.delay_s - 2)}s of what the chart has not drawn yet.`}
        {' '}Changing it while a bot runs starts a new session. Lengthening it pauses trading until the chart catches up.</p>
      <div className="row">
        <label className="inline">Commission $ per lot, round trip <input className="w80" inputMode="decimal" value={comm} onChange={(e) => setComm(e.target.value)} data-testid="commission" /></label>
        <button disabled={!(Number(comm) >= 0) || Number(comm) === term.commission_per_lot} onClick={() => save({ commission_per_lot: Number(comm) }, 'Commission')}>Apply</button>
      </div>
      <p className="hint">Raw-spread accounts charge per lot instead of a wide spread. Spreads come from the broker feed.</p>
      {msg && <div className={`small ${msg.bad ? 'err' : 'ok'}`}>{msg.text}</div>}
    </section>
  )
}

// ------------------------------------------------------------------------------------------------ bot
function BotCard({ meta, live, delay, onChanged, onDelay }: {
  meta: { bots: BotInfo[]; models: ModelRow[]; symbols: string[] }; live: LiveStatus | null; delay: number
  onChanged: () => void; onDelay: (d: number) => void
}) {
  const [name, setName] = useState('scalper')
  const info = meta.bots.find((b) => b.name === name) ?? meta.bots[0]
  const [text, setText] = useState<ParamText>(() => defaultsOf(info))
  const [sym, setSym] = useState(meta.symbols[0])
  const [look, setLook] = useState(true)
  const [lookS, setLookS] = useState(15)
  const [every, setEvery] = useState(info.interval_ms / 1000)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { setText(defaultsOf(info)); setEvery(info.interval_ms / 1000); if (info.needs_forward) setLook(true) }, [info.name])     // eslint-disable-line react-hooks/exhaustive-deps

  const margin = live?.ingest_margin_s ?? 2
  const need = look ? lookS + margin : 0
  const hold = Number(text.hold_s)
  const running = !!live?.running
  const keyInfo = { ...info, params: Object.fromEntries(Object.entries(info.params).filter(([k]) => KEY_PARAMS.includes(k))) }
  const restInfo = { ...info, params: Object.fromEntries(Object.entries(info.params).filter(([k]) => !KEY_PARAMS.includes(k))) }

  const start = async () => {
    const p = parseParams(info, text)
    if (!p.ok) { setErr(p.error); return }
    if (!(every >= 1)) { setErr('decide every: at least 1 second'); return }
    if (look && hold > lookS) { setErr(`the bot holds ${hold}s but can only see ${lookS}s ahead — raise the lookahead to at least the hold`); return }
    setBusy(true)
    try {
      if (running) await labStopLive(true)
      await labStartLive({ bot: info.name, params: p.params, symbols: [sym], forward_s: look ? lookS : 0, interval_s: every })
      setErr(''); onChanged()
    } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  const stop = async (close: boolean) => { setBusy(true); try { await labStopLive(close); onChanged() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }

  return (
    <section className="card" data-testid="bot-card">
      <h3>Bot on the terminal</h3>
      {running && live?.bot && (
        <div className="running">
          <div className="row"><b className="ok">● running</b> {live.bot.name} · {live.bot.symbols.join(', ')} · every {live.bot.interval_s ?? '–'}s ·
            {live.bot.forward_s ? <span className="tag peek">LOOKAHEAD {live.bot.forward_s}s</span> : <span className="tag">BLIND</span>}</div>
          <div className="dim small">decisions {live.stats?.steps ?? 0} · trades opened {live.stats?.opened ?? 0} · refused {live.stats?.rejected ?? 0}{live.stats?.halt_reason ? ` · HALTED: ${live.stats.halt_reason}` : ''}</div>
          <div className="row"><button onClick={() => stop(false)} disabled={busy} data-testid="bot-stop">Stop</button><button onClick={() => stop(true)} disabled={busy}>Stop &amp; close positions</button></div>
        </div>)}
      {live?.halted && !running && <div className="err small">Last bot was halted: {live.stats?.halt_reason}</div>}

      <div className="grid two">
        <label>Bot<select value={info.name} onChange={(e) => setName(e.target.value)} data-testid="bot-name">{meta.bots.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}</select></label>
        <label>Pair<select value={sym} onChange={(e) => setSym(e.target.value)}>{meta.symbols.map((s) => <option key={s}>{s}</option>)}</select></label>
        <label>Decide every (seconds)<input type="number" min={1} value={every} onChange={(e) => setEvery(Number(e.target.value))} data-testid="bot-every" /></label>
      </div>
      <p className="hint">{info.description}</p>

      <div className={`fwd ${look ? 'on' : ''}`}>
        <div className="seg">
          <button className={!look ? 'on' : ''} disabled={info.needs_forward} onClick={() => setLook(false)} data-testid="look-off">Blind</button>
          <button className={look ? 'on' : ''} onClick={() => setLook(true)} data-testid="look-on">Lookahead</button>
        </div>
        {look && <label className="inline">sees the next <input className="w60" type="number" min={1} value={lookS} onChange={(e) => setLookS(Math.max(1, Number(e.target.value) || 1))} data-testid="look-s" /> s</label>}
        <span className="hint">{look ? 'Trades only what the coming seconds confirm (the teacher). Trades are tagged peeked.' : 'Sees only what the chart shows — the real-world condition.'}</span>
        {look && need > delay && <div className="err small full">Needs a delay of at least {need}s (now {delayLabel(delay)}). <button onClick={() => onDelay(Math.ceil(need))}>Set delay to {Math.ceil(need)}s</button></div>}
      </div>

      <ParamForm info={keyInfo} text={text} onChange={setText} models={meta.models} />
      {Object.keys(restInfo.params).length > 0 && <details><summary className="dim small">More bot settings</summary><ParamForm info={restInfo} text={text} onChange={setText} models={meta.models} /></details>}
      <div className="row">
        <button className="primary" disabled={busy || (look && need > delay)} onClick={start} data-testid="bot-start">{running ? 'Apply & restart' : 'Start on the terminal'}</button>
        {running && <span className="hint">restarting closes the bot's open positions and starts a new session</span>}
        {err && <span className="err small" data-testid="bot-error">{err}</span>}
      </div>
      {live && live.log.length > 0 && (
        <details><summary className="dim small">Bot activity</summary>
          <div className="log">{live.log.slice(0, 20).map((l) => <div key={l.id} className={['reject', 'error', 'halt'].includes(l.kind) ? 'err' : ''}>{new Date(l.t_ms).toLocaleTimeString()} · {l.kind} · {l.detail}</div>)}</div></details>)}
    </section>
  )
}

// ------------------------------------------------------------------------------------------------ one session
function sessionTags(s: SessionRow) {
  const c = s.config
  return (<>
    <b>#{s.id} {c.name}</b>
    {c.forward_s ? <span className="tag peek">LOOKAHEAD {c.forward_s}s</span> : <span className="tag">BLIND</span>}
    <span className="dim small">every {c.interval_s ?? '–'}s · hold {String(c.params.hold_s ?? '–')}s · delay {delayLabel(s.delay_s)} · ${s.commission_per_lot}/lot{c.params.blind_signal && !c.forward_s ? ` · ${c.params.blind_signal}` : ''}</span>
  </>)
}

function Tiles({ t, open }: { t: Totals; open?: number }) {
  const tiles: [string, string, string, string?][] = [
    ['Trades', String(t.trades), `${t.buys} buy · ${t.sells} sell`],
    ['Win rate', pct(t.win_pct), `${t.wins} of ${t.trades} closed in profit`],
    ['Right direction', pct(t.right_pct), 'price moved its way (before costs)'],
    ['Lookahead agreed', pct(t.agree_pct), `${t.agree} same · ${t.opposite} opposite · ${t.none} no trade`],
    ['Net', usd(t.net_usd), `${n(t.avg_net_pips, 2, true)} pips / trade`, pol(t.net_usd)],
  ]
  if (open !== undefined) tiles.push(['Open P&L', usd(open), 'positions still open', pol(open)])
  return <div className="tiles">{tiles.map(([k, v, h, c]) => <div key={k} className="tile"><span className="k">{k}</span><span className={`v ${c ?? ''}`}>{v}</span><span className="h">{h}</span></div>)}</div>
}

function SessionCard({ s, tz, minutes, setMinutes, isLatest }: { s: SessionDetail; tz: string; minutes: number; setMinutes: (m: number) => void; isLatest: boolean }) {
  const live = s.stopped_ms === null
  return (
    <section className="card" data-testid="session-card">
      <div className="row between">
        <h3 className="m0">{live ? 'Current session' : isLatest ? 'Last session' : 'Session'}</h3>
        <span className="dim small">{day(s.started_ms, tz)} {clock(s.started_ms, tz, false)} → {s.stopped_ms ? clock(s.stopped_ms, tz, false) : 'now'}{s.end_reason && s.stopped_ms ? ` · ${s.end_reason}` : ''}</span>
      </div>
      <div className="row">{sessionTags(s)}</div>
      <Tiles t={s.totals} open={live ? s.unrealized_usd : undefined} />

      <div className="row between">
        <h4 className="m0">Per period</h4>
        <div className="seg">{MINUTES.map((m) => <button key={m} className={minutes === m ? 'on' : ''} onClick={() => setMinutes(m)}>{m} min</button>)}</div>
      </div>
      {s.periods.length ? <>
        <PeriodBars periods={s.periods} tz={tz} />
        <table className="tbl num" data-testid="periods"><thead><tr><th>period</th><th>trades</th><th>win</th><th>right</th><th>lookahead agreed</th><th>net pips</th><th>net</th><th>running total</th></tr></thead><tbody>
          {[...s.periods].reverse().map((p) => <tr key={p.start_ms}><td>{clock(p.start_ms, tz, false)}–{clock(p.end_ms, tz, false)}</td><td>{p.trades}</td><td>{pct(p.win_pct)}</td><td>{pct(p.right_pct)}</td><td>{pct(p.agree_pct)}</td>
            <td className={pol(p.net_pips)}>{n(p.net_pips, 1, true)}</td><td className={pol(p.net_usd)}>{usd(p.net_usd)}</td><td className={pol(p.cum_usd)}>{usd(p.cum_usd)}</td></tr>)}
        </tbody></table></> : <p className="dim small">No closed trades yet in this session.</p>}

      {s.curve.length > 1 && <><h4>Running P&amp;L, trade by trade</h4><CumLine pts={s.curve} tz={tz} /></>}

      {s.open_positions.length > 0 && <><h4>Open now</h4>
        <table className="tbl num"><tbody>{s.open_positions.map((p) => <tr key={p.id}><td>{p.symbol}</td><td className={p.side === 'buy' ? 'buy' : 'sell'}>{p.side}</td><td>{p.volume}</td><td>{clock(p.open_ms, tz)}</td><td className={pol(p.pips)}>{n(p.pips, 1, true)} pips</td><td className={pol(p.profit)}>{usd(p.profit)}</td></tr>)}</tbody></table></>}

      {s.trades.length > 0 && <><h4>Latest trades</h4><TradesTable rows={s.trades} tz={tz} /></>}
    </section>
  )
}

function TradesTable({ rows, tz }: { rows: Judged[]; tz: string }) {
  const la = (x: Judged['lookahead']) => (x === null ? <span className="dim">waiting</span> : x === 'agree' ? <span className="pos">agreed</span> : x === 'opposite' ? <span className="neg">opposite</span> : <span className="dim">no trade</span>)
  return (
    <div className="scroll"><table className="tbl num" data-testid="trades"><thead><tr><th>opened</th><th>side</th><th>held</th><th title="mid-price move in the trade's favour, before costs">moved its way</th><th>net pips</th><th>net</th><th>right?</th><th>lookahead</th><th>exit</th></tr></thead><tbody>
      {rows.map((r) => <tr key={r.id}><td>{clock(r.open_ms, tz)}</td><td className={r.side === 'buy' ? 'buy' : 'sell'}>{r.side}{r.peeked ? <span className="tag peek">peeked</span> : null}</td><td>{n(r.duration_s, 0)}s</td>
        <td className={pol(r.mid_move_pips)}>{n(r.mid_move_pips, 1, true)}</td><td className={pol(r.net_pips)}>{n(r.net_pips, 1, true)}</td><td className={pol(r.net)}>{usd(r.net)}</td>
        <td>{r.right ? '✓' : '✗'}</td><td>{la(r.lookahead)}</td><td className="dim">{r.reason}</td></tr>)}
    </tbody></table></div>
  )
}

// ------------------------------------------------------------------------------------------------ all sessions
function SessionsCard({ rows, sel, onSel, tz }: { rows: SessionRow[]; sel: number | null; onSel: (id: number | null) => void; tz: string }) {
  return (
    <section className="card" data-testid="sessions-card">
      <h3>Sessions <span className="dim small">— one bot under one set of conditions; compare lookahead against blind, delay against delay</span></h3>
      <div className="scroll"><table className="tbl num"><thead><tr><th>#</th><th>when</th><th>mode</th><th>every / hold</th><th>delay</th><th>trades</th><th>win</th><th>right</th><th>agreed</th><th>pips/trade</th><th>net</th></tr></thead><tbody>
        {rows.map((s, i) => <tr key={s.id} className={`click ${sel === s.id ? 'sel' : ''}`} onClick={() => onSel(i === 0 ? null : s.id)}>
          <td>{s.id}</td><td>{day(s.started_ms, tz)} {clock(s.started_ms, tz, false)}{s.stopped_ms === null ? <span className="tag live">live</span> : ''}</td>
          <td>{s.config.name} {s.config.forward_s ? <span className="tag peek">LA {s.config.forward_s}s</span> : <span className="tag">blind</span>}</td>
          <td>{s.config.interval_s ?? '–'}s / {String(s.config.params.hold_s ?? '–')}s</td><td>{delayLabel(s.delay_s)}</td>
          <td>{s.totals.trades}</td><td>{pct(s.totals.win_pct)}</td><td>{pct(s.totals.right_pct)}</td><td>{pct(s.totals.agree_pct)}</td>
          <td className={pol(s.totals.avg_net_pips)}>{n(s.totals.avg_net_pips, 2, true)}</td><td className={pol(s.totals.net_usd)}>{usd(s.totals.net_usd)}</td></tr>)}
      </tbody></table></div>
    </section>
  )
}

// ------------------------------------------------------------------------------------------------ charts (one axis, polarity = up/down colour + sign)
const W = 640, H = 130, PAD = 6

function PeriodBars({ periods, tz }: { periods: Period[]; tz: string }) {
  const [hi, setHi] = useState<number | null>(null)
  const max = Math.max(1e-9, ...periods.map((p) => Math.abs(p.net_usd)))
  const mid = H / 2
  const slot = Math.min(48, (W - 2 * PAD) / periods.length)          // a lone period is a bar, not a wall
  const bw = Math.max(2, slot - 2)
  const h = hi === null ? null : periods[hi]
  return (
    <div className="chart">
      <div className="readout">{h ? `${clock(h.start_ms, tz, false)}–${clock(h.end_ms, tz, false)} · ${h.trades} trades · win ${pct(h.win_pct)} · ${usd(h.net_usd)}` : 'Net per period — hover a bar'}</div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Net P&L per period" onMouseLeave={() => setHi(null)}>
        <line x1={0} x2={W} y1={mid} y2={mid} className="axis" />
        {periods.map((p, i) => {
          const len = Math.abs(p.net_usd) / max * (mid - PAD)
          const x = PAD + i * slot + (slot - bw) / 2
          return <g key={p.start_ms} onMouseEnter={() => setHi(i)}>
            <rect x={PAD + i * slot} y={0} width={slot} height={H} fill="transparent" />
            {p.trades > 0 && <rect x={x} y={p.net_usd >= 0 ? mid - len : mid} width={bw} height={Math.max(1, len)} rx={Math.min(2, bw / 2)} className={p.net_usd >= 0 ? 'bar-up' : 'bar-down'} opacity={hi === null || hi === i ? 1 : 0.45} />}
          </g>
        })}
      </svg>
    </div>
  )
}

function CumLine({ pts, tz }: { pts: { t_ms: number; cum_usd: number }[]; tz: string }) {
  const [hi, setHi] = useState<number | null>(null)
  const { path, xs, ys, zero } = useMemo(() => {
    const lo = Math.min(0, ...pts.map((p) => p.cum_usd)), top = Math.max(0, ...pts.map((p) => p.cum_usd))
    const span = top - lo || 1
    const xs = pts.map((_, i) => PAD + (i / Math.max(1, pts.length - 1)) * (W - 2 * PAD))
    const y = (v: number) => H - PAD - ((v - lo) / span) * (H - 2 * PAD)
    const ys = pts.map((p) => y(p.cum_usd))
    return { path: xs.map((x, i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${ys[i].toFixed(1)}`).join(' '), xs, ys, zero: y(0) }
  }, [pts])
  const move = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const x = ((e.clientX - r.left) / r.width) * W
    let best = 0
    xs.forEach((v, i) => { if (Math.abs(v - x) < Math.abs(xs[best] - x)) best = i })
    setHi(best)
  }
  const last = pts[pts.length - 1].cum_usd
  const p = hi === null ? null : pts[hi]
  return (
    <div className="chart">
      <div className="readout">{p ? `after trade ${hi! + 1} (${clock(p.t_ms, tz)}): ${usd(p.cum_usd)}` : `${pts.length} trades · ${usd(last)}`}</div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Cumulative P&L" onMouseMove={move} onMouseLeave={() => setHi(null)}>
        <line x1={0} x2={W} y1={zero} y2={zero} className="axis dash" />
        <path d={path} className={`cum ${last >= 0 ? 'up' : 'down'}`} vectorEffect="non-scaling-stroke" />
        {hi !== null && <><line x1={xs[hi]} x2={xs[hi]} y1={0} y2={H} className="axis" vectorEffect="non-scaling-stroke" /><circle cx={xs[hi]} cy={ys[hi]} r={4} className={`dot ${pts[hi].cum_usd >= 0 ? 'up' : 'down'}`} /></>}
      </svg>
    </div>
  )
}
