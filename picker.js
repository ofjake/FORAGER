import fs from 'fs';
import yahooFinance from 'yahoo-finance2';

const STATE_FILE = './picks.json';
const BATCH_SIZE = 10;

function stripTags(html) {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTableConstituents(html, tableId, defaultSector) {
  const tableRegex = new RegExp(`id="${tableId}"[\\s\\S]*?<\\/table>`, 'i');
  const tableMatch = html.match(tableRegex);
  if (!tableMatch) return [];

  const rows = [...tableMatch[0].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (rows.length < 2) return [];

  const headerCells = [...rows[0][1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map(m =>
    stripTags(m[1]).toLowerCase()
  );

  const tickerIdx = headerCells.findIndex(h => h.includes('ticker') || h.includes('symbol'));
  const nameIdx = headerCells.findIndex(h => h.includes('company') || h.includes('security'));
  const sectorIdx = headerCells.findIndex(h => h.includes('sector') || h.includes('industry'));

  const seen = new Set();
  const list = [];

  for (const row of rows.slice(1)) {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m => stripTags(m[1]));
    if (!cells.length) continue;

    let ticker = tickerIdx >= 0 ? cells[tickerIdx] : (cells[1] || cells[0]);
    if (!ticker) continue;
    ticker = ticker.toUpperCase();

    // Yahoo Finance expects dashes instead of dots for share classes (e.g., BRK-B)
    const cleanTicker = ticker.replace(/\./g, '-');
    if (!/^[A-Z-]+$/.test(cleanTicker) || seen.has(cleanTicker)) continue;
    seen.add(cleanTicker);

    const name = (nameIdx >= 0 && cells[nameIdx]) ? cells[nameIdx] : cleanTicker;
    const sector = (sectorIdx >= 0 && cells[sectorIdx]) ? cells[sectorIdx] : defaultSector;

    list.push({ ticker: cleanTicker, name, sector });
  }

  return list;
}

async function getNasdaq100() {
  const res = await fetch('https://en.wikipedia.org/wiki/Nasdaq-100');
  if (!res.ok) throw new Error(`Failed to fetch Nasdaq-100 list (${res.status})`);
  const html = await res.text();
  return parseTableConstituents(html, 'constituents', 'Nasdaq-100');
}

async function getSP500() {
  const res = await fetch('https://en.wikipedia.org/wiki/List_of_S%26P_500_companies');
  if (!res.ok) throw new Error(`Failed to fetch S&P 500 list (${res.status})`);
  const html = await res.text();
  return parseTableConstituents(html, 'constituents', 'S&P 500');
}

function calcReturn(quotes, startDate, endPrice) {
  const filtered = quotes.filter(q => new Date(q.date) >= startDate);
  const startQuote = filtered[0] || quotes[0];
  if (!startQuote || !startQuote.close) return 0;
  return Number((((endPrice - startQuote.close) / startQuote.close) * 100).toFixed(2));
}

async function fetchStockHistory(item) {
  const twoYearsAgo = new Date();
  twoYearsAgo.setFullYear(twoYearsAgo.getFullYear() - 2);

  try {
    const result = await yahooFinance.chart(item.ticker, {
      period1: twoYearsAgo,
      interval: '1d',
    });

    const quotes = (result.quotes || []).filter(q => q.close !== null && q.close !== undefined);
    if (quotes.length < 2) return null;

    const endPrice = quotes[quotes.length - 1].close;
    const price2Y = quotes[0].close;

    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

    const oneYearAgo = new Date();
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

    const ytdStart = new Date(new Date().getFullYear(), 0, 1);

    return {
      ticker: item.ticker,
      name: item.name,
      sector: item.sector,
      price: Number(endPrice.toFixed(2)),
      price2Y: Number(price2Y.toFixed(2)),
      ret6M: calcReturn(quotes, sixMonthsAgo, endPrice),
      ret1Y: calcReturn(quotes, oneYearAgo, endPrice),
      retYTD: calcReturn(quotes, ytdStart, endPrice),
    };
  } catch {
    return null;
  }
}

async function fetchInBatches(items, label) {
  console.log(`Checking ${items.length} ${label} stocks...`);
  const results = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = items.slice(i, i + BATCH_SIZE);
    const data = await Promise.all(batch.map(fetchStockHistory));
    results.push(...data.filter(Boolean));
  }
  return results;
}

function toPick(stock, returnKey) {
  return {
    ticker: stock.ticker,
    name: stock.name,
    sector: stock.sector,
    price: stock.price,
    price2Y: stock.price2Y,
    pctReturn: stock[returnKey],
  };
}

async function run() {
  const existing = fs.existsSync(STATE_FILE)
    ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    : {};

  // 1. Fetch Nasdaq-100 Top 2 (6-Month Return)
  const ndxConstituents = await getNasdaq100();
  const ndxResults = await fetchInBatches(ndxConstituents, 'Nasdaq-100');
  const topTwoNDX = [...ndxResults]
    .sort((a, b) => b.ret6M - a.ret6M)
    .slice(0, 2)
    .map(s => toPick(s, 'ret6M'));

  // 2. Fetch S&P 500 Top 2 (1-Year & YTD Return)
  const spConstituents = await getSP500();
  const spResults = await fetchInBatches(spConstituents, 'S&P 500');
  const topTwoSP1Y = spResults.length
    ? [...spResults].sort((a, b) => b.ret1Y - a.ret1Y).slice(0, 2).map(s => toPick(s, 'ret1Y'))
    : (existing.sp500?.oneYear || []);
  const topTwoSPYTD = spResults.length
    ? [...spResults].sort((a, b) => b.retYTD - a.retYTD).slice(0, 2).map(s => toPick(s, 'retYTD'))
    : (existing.sp500?.ytd || []);

  // 3. Detect Nasdaq-100 bi-weekly rotation (accept legacy `nasdaq` key too)
  const prev = existing.picks || existing.nasdaq || [];
  const prevTickers = prev.map(p => p.ticker);
  const finalNDX = topTwoNDX.length ? topTwoNDX : prev.slice(0, 2);
  const newTickers = finalNDX.map(p => p.ticker);

  const dropped = prevTickers.filter(t => !newTickers.includes(t));
  const added = newTickers.filter(t => !prevTickers.includes(t));

  const action = (dropped.length > 0 || added.length > 0)
    ? `Action: Replace ${dropped.join(', ') || 'None'} with ${added.join(', ')}`
    : 'Action: Hold current Nasdaq-100 positions.';

  console.log('\n--- NASDAQ-100 TOP 2 (6M Return) ---');
  finalNDX.forEach((s, i) => console.log(`${i + 1}. ${s.ticker} (${s.name}): ${s.pctReturn >= 0 ? '+' : ''}${s.pctReturn}% ($${s.price})`));

  console.log('\n--- S&P 500 TOP 2 (1Y Return) ---');
  topTwoSP1Y.forEach((s, i) => console.log(`${i + 1}. ${s.ticker} (${s.name}): ${s.pctReturn >= 0 ? '+' : ''}${s.pctReturn}% ($${s.price})`));

  console.log('\n--- S&P 500 TOP 2 (YTD Return) ---');
  topTwoSPYTD.forEach((s, i) => console.log(`${i + 1}. ${s.ticker} (${s.name}): ${s.pctReturn >= 0 ? '+' : ''}${s.pctReturn}% ($${s.price})`));

  console.log(`\n${action}`);

  const payload = {
    updated: new Date().toISOString(),
    action,
    picks: finalNDX,
    sp500: {
      oneYear: topTwoSP1Y,
      ytd: topTwoSPYTD,
    },
  };

  fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2));
}

run();
