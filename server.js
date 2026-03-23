#!/usr/bin/env node
/**
 * Mission Control API Server
 * Serves the dashboard and provides real data from the Polymarket paper trading bot.
 * Uses only built-in Node.js modules — no npm dependencies.
 *
 * Usage:  node server.js
 * Port:   8080
 */

const http = require('http');
const fs   = require('fs');
const path = require('path');

const PORT        = 8080;
const DATA_DIR    = path.join(process.env.HOME, '.polymarket-bot');
const DASHBOARD   = path.join(__dirname, 'index.html');

// ── helpers ────────────────────────────────────────────────────────────────

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  } catch (e) {
    return null;
  }
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function json(res, data, status = 200) {
  cors(res);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function ageString(isoDate) {
  if (!isoDate) return '?';
  const ms  = Date.now() - new Date(isoDate).getTime();
  const sec = Math.floor(ms / 1000);
  if (sec < 60)         return `${sec}s`;
  if (sec < 3600)       return `${Math.floor(sec / 60)}m`;
  if (sec < 86400)      return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

// ── API handlers ───────────────────────────────────────────────────────────

function apiPortfolio(res) {
  const p = readJSON('paper_portfolio.json');
  if (!p) return json(res, { error: 'No portfolio data' }, 503);

  const positions   = p.positions || {};
  const posArr      = Object.values(positions).filter(pos => !pos.closed);

  // Compute total position value and unrealised P&L
  let positionValue = 0;
  let unrealisedPnL = 0;
  posArr.forEach(pos => {
    const val  = pos.shares * (pos.current_price || pos.avg_price);
    positionValue += val;
    unrealisedPnL += val - pos.cost;
  });

  const totalValue   = p.cash + positionValue;
  const totalPnL     = totalValue - p.bankroll;
  const totalPnLPct  = ((totalPnL / p.bankroll) * 100).toFixed(2);
  const winRate      = p.total_trades > 0
    ? ((p.winning_trades / p.total_trades) * 100).toFixed(1)
    : '0.0';

  json(res, {
    bankroll:      p.bankroll,
    cash:          p.cash,
    positionValue,
    totalValue,
    totalPnL,
    totalPnLPct,
    totalTrades:   p.total_trades || 0,
    winningTrades: p.winning_trades || 0,
    winRate,
    updatedAt:     p.updated_at,
  });
}

function apiPositions(res) {
  const p = readJSON('paper_portfolio.json');
  if (!p) return json(res, { error: 'No portfolio data' }, 503);

  const positions = Object.values(p.positions || {})
    .filter(pos => !pos.closed)
    .map(pos => {
      const currentPrice = pos.current_price || pos.avg_price;
      const value        = pos.shares * currentPrice;
      const pnl          = value - pos.cost;
      const pnlPct       = ((pnl / pos.cost) * 100).toFixed(2);
      return {
        market:       pos.question,
        marketId:     pos.market_id,
        side:         pos.direction,
        shares:       pos.shares,
        cost:         pos.cost,
        entry:        pos.avg_price,
        current:      currentPrice,
        value,
        pnl,
        pnlPct,
        engine:       pos.engine,
        age:          ageString(pos.opened_at),
        openedAt:     pos.opened_at,
      };
    })
    .sort((a, b) => new Date(b.openedAt) - new Date(a.openedAt));

  json(res, { positions, count: positions.length });
}

function apiTrades(res) {
  const trades = readJSON('paper_trades.json');
  if (!trades) return json(res, { error: 'No trade data' }, 503);

  const recent = [...trades]
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .slice(0, 20)
    .map(t => ({
      tradeId:    t.trade_id,
      market:     t.question,
      marketId:   t.market_id,
      side:       t.direction,
      engine:     t.engine,
      cost:       t.cost,
      shares:     t.shares,
      entryPrice: t.entry_price,
      exitPrice:  t.exit_price,
      pnl:        t.pnl,
      edge:       t.edge,
      status:     t.status,
      notes:      t.notes,
      timestamp:  t.timestamp,
      age:        ageString(t.timestamp),
    }));

  json(res, { trades: recent, total: trades.length });
}

function apiStatus(res) {
  const p      = readJSON('paper_portfolio.json');
  const trades = readJSON('paper_trades.json');

  if (!p) return json(res, { error: 'No data available' }, 503);

  // Count trades per engine
  const engineCounts  = { scanner: 0, arbitrage: 0, edge: 0 };
  const enginePnL     = { scanner: 0, arbitrage: 0, edge: 0 };
  const engineWins    = { scanner: 0, arbitrage: 0, edge: 0 };

  if (trades) {
    trades.forEach(t => {
      const eng = (t.engine || 'scanner').toLowerCase();
      if (engineCounts[eng] !== undefined) {
        engineCounts[eng]++;
        if (t.pnl !== null && t.pnl > 0) engineWins[eng]++;
        if (t.pnl !== null) enginePnL[eng] += t.pnl;
      }
    });
  }

  // Count open positions per engine
  const openPositions = Object.values(p.positions || {}).filter(pos => !pos.closed);
  const engineOpen    = { scanner: 0, arbitrage: 0, edge: 0 };
  openPositions.forEach(pos => {
    const eng = (pos.engine || 'scanner').toLowerCase();
    if (engineOpen[eng] !== undefined) engineOpen[eng]++;
  });

  json(res, {
    engines: {
      scanner: {
        name:         'Scanner',
        status:       'running',
        tradesPlaced: engineCounts.scanner,
        openPositions: engineOpen.scanner,
        totalPnL:     enginePnL.scanner,
        winRate:      engineCounts.scanner > 0
          ? ((engineWins.scanner / engineCounts.scanner) * 100).toFixed(1)
          : '0.0',
      },
      arbitrage: {
        name:         'Arbitrage',
        status:       'running',
        tradesPlaced: engineCounts.arbitrage,
        openPositions: engineOpen.arbitrage,
        totalPnL:     enginePnL.arbitrage,
        winRate:      engineCounts.arbitrage > 0
          ? ((engineWins.arbitrage / engineCounts.arbitrage) * 100).toFixed(1)
          : '0.0',
      },
      edge: {
        name:         'Edge',
        status:       engineCounts.edge > 0 ? 'running' : 'standby',
        tradesPlaced: engineCounts.edge,
        openPositions: engineOpen.edge,
        totalPnL:     enginePnL.edge,
        winRate:      engineCounts.edge > 0
          ? ((engineWins.edge / engineCounts.edge) * 100).toFixed(1)
          : '0.0',
      },
    },
    bankroll:    p.bankroll,
    updatedAt:   p.updated_at,
    dataDir:     DATA_DIR,
  });
}

// ── HTTP server ────────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  const url    = req.url.split('?')[0];
  const method = req.method.toUpperCase();

  // CORS preflight
  if (method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  // API routes
  if (url === '/api/portfolio') return apiPortfolio(res);
  if (url === '/api/positions') return apiPositions(res);
  if (url === '/api/trades')    return apiTrades(res);
  if (url === '/api/status')    return apiStatus(res);

  // Serve dashboard HTML
  if (url === '/' || url === '/index.html') {
    try {
      const html = fs.readFileSync(DASHBOARD, 'utf8');
      cors(res);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch (e) {
      res.writeHead(404);
      return res.end('Dashboard not found');
    }
  }

  // 404
  cors(res);
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Mission Control server running at http://localhost:${PORT}`);
  console.log(`  Dashboard:  http://localhost:${PORT}/`);
  console.log(`  Portfolio:  http://localhost:${PORT}/api/portfolio`);
  console.log(`  Positions:  http://localhost:${PORT}/api/positions`);
  console.log(`  Trades:     http://localhost:${PORT}/api/trades`);
  console.log(`  Status:     http://localhost:${PORT}/api/status`);
  console.log(`  Data dir:   ${DATA_DIR}`);
});
