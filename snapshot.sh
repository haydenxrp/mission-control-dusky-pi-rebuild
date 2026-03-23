#!/usr/bin/env bash
# snapshot.sh — Refresh bot data and bake a new EMBEDDED_SNAPSHOT into index.html
# Run periodically to keep the Vercel deployment showing fresh data.
#
# Usage:
#   ./snapshot.sh              # regenerate snapshot only (no bot run)
#   ./snapshot.sh --run-bot    # run the bot first, then regenerate
#
# Typical cron (every 30 min):
#   */30 * * * * /data/.openclaw/workspace/mission-control/snapshot.sh >> /tmp/snapshot.log 2>&1

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INDEX_HTML="$SCRIPT_DIR/index.html"
BOT_DIR="/data/.openclaw/workspace/polymarket-bot"

echo "[snapshot.sh] $(date -u '+%Y-%m-%dT%H:%M:%SZ') — starting"

# ── Optionally run the bot to refresh prices ──────────────────────────────────
if [[ "$1" == "--run-bot" ]]; then
  echo "[snapshot.sh] Running bot to refresh prices..."
  cd "$BOT_DIR" && python3 bot.py run
  echo "[snapshot.sh] Bot run complete."
fi

# ── Generate fresh EMBEDDED_SNAPSHOT JSON ─────────────────────────────────────
echo "[snapshot.sh] Generating snapshot..."

SNAPSHOT_JSON=$(python3 - << 'PYEOF'
import json, os, sys
from datetime import datetime

home = os.path.expanduser('~')
port_path   = f'{home}/.polymarket-bot/paper_portfolio.json'
trades_path = f'{home}/.polymarket-bot/paper_trades.json'

if not os.path.exists(port_path):
    print(f"ERROR: {port_path} not found", file=sys.stderr)
    sys.exit(1)

with open(port_path) as f:
    port = json.load(f)
with open(trades_path) as f:
    trades_raw = json.load(f)

snapshot_ts = port['updated_at']
snap_dt = datetime.fromisoformat(snapshot_ts)

def age_str(ts):
    dt = datetime.fromisoformat(ts)
    delta = snap_dt - dt
    secs = int(delta.total_seconds())
    if secs < 60: return "just now"
    elif secs < 3600: return f"{secs//60}m ago"
    else: return f"{secs//3600}h ago"

cash         = port['cash']
bankroll     = port['bankroll']
total_trades = port['total_trades']
winning_trades = port['winning_trades']

positions_arr = []
pos_value = 0
for k, p in port['positions'].items():
    if not p.get('closed'):
        val = p['shares'] * p['current_price']
        pos_value += val
        pnl = (p['current_price'] - p['avg_price']) * p['shares']
        pnl_pct = round(pnl / p['cost'] * 100, 2) if p['cost'] else 0
        positions_arr.append({
            'market':  p['question'],
            'side':    p['direction'],
            'cost':    round(p['cost'], 2),
            'entry':   p['avg_price'],
            'current': p['current_price'],
            'pnl':     round(pnl, 4),
            'pnlPct':  pnl_pct,
            'engine':  p['engine'],
            'age':     age_str(p['opened_at'])
        })

total_value   = round(pos_value + cash, 2)
total_pnl     = round(total_value - bankroll, 2)
total_pnl_pct = round(total_pnl / bankroll * 100, 2)
win_rate      = round(winning_trades / total_trades * 100, 1) if total_trades else 0

portfolio = {
    'bankroll':    bankroll,
    'cash':        round(cash, 2),
    'totalValue':  total_value,
    'totalPnL':    total_pnl,
    'totalPnLPct': total_pnl_pct,
    'totalTrades': total_trades,
    'winRate':     win_rate,
    'positions':   len(positions_arr)
}

trades_arr = []
for t in trades_raw:
    trades_arr.append({
        'id':        t['trade_id'],
        'market':    t['question'],
        'side':      t['direction'],
        'price':     t['entry_price'],
        'cost':      round(t['cost'], 2),
        'engine':    t['engine'],
        'timestamp': t['timestamp'],
        'age':       age_str(t['timestamp']),
        'pnl':       t['pnl'],
        'notes':     t.get('notes', '')
    })
trades_arr.sort(key=lambda x: x['timestamp'], reverse=True)

eng_counts = {}
for t in trades_raw:
    e = t['engine']
    if e not in eng_counts:
        eng_counts[e] = {'trades': 0, 'pnl': 0, 'wins': 0}
    eng_counts[e]['trades'] += 1
    if t['pnl'] and t['pnl'] > 0:
        eng_counts[e]['wins'] += 1

eng_open = {}
for p in port['positions'].values():
    if not p.get('closed'):
        e = p['engine']
        eng_open[e] = eng_open.get(e, 0) + 1

def mk_engine(key, name):
    c  = eng_counts.get(key, {'trades': 0, 'pnl': 0, 'wins': 0})
    n  = c['trades']
    wr = round(c['wins'] / n * 100, 1) if n else 0
    return {
        'name':         name,
        'status':       'running',
        'tradesPlaced': n,
        'openPositions': eng_open.get(key, 0),
        'totalPnL':     round(c['pnl'], 2),
        'winRate':      wr
    }

sports_mm_path = f'{home}/.polymarket-bot/sports_mm_state.json'
sports_mm_data = {}
if os.path.exists(sports_mm_path):
    try:
        with open(sports_mm_path) as f:
            raw_smm = json.load(f)
        sports_mm_data = {
            'daily_pnl':   round(raw_smm.get('daily_pnl', 0), 2),
            'total_pnl':   round(raw_smm.get('total_pnl', 0), 2),
            'fills_today': raw_smm.get('fills_today', 0),
            'status':      raw_smm.get('status', 'live'),
        }
    except Exception as e:
        print(f"WARN: could not load sports_mm_state.json: {e}", file=sys.stderr)

status = {
    'engines': {
        'scanner':   mk_engine('scanner',   'Scanner'),
        'arbitrage': mk_engine('arbitrage', 'Arbitrage'),
        'edge':      mk_engine('edge',      'Edge'),
    },
    'sports_mm': sports_mm_data if sports_mm_data else None,
}

snapshot = {
    'portfolio': portfolio,
    'positions': {'positions': positions_arr},
    'trades':    {'trades': trades_arr},
    'status':    status,
    'snapshotTime': snapshot_ts
}

# Single-line JSON (no pretty-print) for safe sed replacement
print(json.dumps(snapshot, separators=(',', ':')))
PYEOF
)

if [[ -z "$SNAPSHOT_JSON" ]]; then
  echo "[snapshot.sh] ERROR: failed to generate snapshot JSON"
  exit 1
fi

echo "[snapshot.sh] Snapshot generated (${#SNAPSHOT_JSON} bytes)"

# ── Inject into index.html using Python (handles special chars safely) ─────────
SNAP_TMPFILE=$(mktemp)
printf '%s' "$SNAPSHOT_JSON" > "$SNAP_TMPFILE"
trap 'rm -f "$SNAP_TMPFILE"' EXIT

python3 - "$INDEX_HTML" "$SNAP_TMPFILE" << 'PYEOF'
import sys, re

html_path     = sys.argv[1]
with open(sys.argv[2], 'r') as f:
    snapshot_json = f.read()

with open(html_path, 'r', encoding='utf-8') as f:
    content = f.read()

# Replace the EMBEDDED_SNAPSHOT assignment line
pattern = r'(const EMBEDDED_SNAPSHOT = )(\{.*?\});'
replacement = r'\g<1>' + snapshot_json + r';'
new_content, count = re.subn(pattern, replacement, content, count=1)

if count == 0:
    print("ERROR: could not find EMBEDDED_SNAPSHOT in index.html", file=sys.stderr)
    sys.exit(1)

with open(html_path, 'w', encoding='utf-8') as f:
    f.write(new_content)

print(f"[snapshot.sh] Injected snapshot into {html_path}")
PYEOF

echo "[snapshot.sh] Done. index.html updated with fresh snapshot."
