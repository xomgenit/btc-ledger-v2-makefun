// BTC Ledger v2: equal-weight trend filter across ETH, SOL and RAY.
//
// Score is final BTC penalised by the worst drawdown, so the bot keeps a
// simple, symmetric book: roughly one third of total holdings in each asset
// while that asset's own 2-hour (8 x 15-minute) BTC-quoted trend is not
// negative, and cash otherwise. Decisions are only revisited every 8 steps,
// which keeps turnover (and the 0.3% fee on every fill) low.
//
// The bot mirrors the harness ledger exactly with BigInt arithmetic:
// cash in pBTC, quantities in 10^-12 units, prices in pBTC per whole unit,
// buys/sells filling at the asset's next candle open with a 9970/10000 fee
// factor. Pending orders are applied when that asset's next line arrives
// (its open is the fill price); an order whose asset has no candle at the
// next step is dropped, matching the harness rejection rule.

const SCALE = 1000000000000n; // 10^12: pBTC per BTC, quantity units per asset
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const STEP_MS = 900000;
const LOOKBACK = 8; // steps (2 hours) for the momentum window
const CHECK_EVERY = 8; // steps between trend checks
const ENTRY_MOM = 0.01; // log-return threshold to (re-)enter
const INITIAL_PCT: Record<string, number> = { ETH: 33, SOL: 33, RAY: 34 };
const REENTRY_PCT = 33;

type Pending = {
  asset: string;
  kind: "buy" | "sell";
  step: number; // step at which the order was decided
  spend: bigint; // buy: pBTC to spend at fill
  qty: bigint; // sell: quantity units to sell at fill
};

let cash: bigint = SCALE; // 1 BTC in pBTC
const positions = new Map<string, bigint>(); // asset -> quantity units
const latestClose = new Map<string, bigint>(); // asset -> pBTC price
const closeByStep = new Map<string, Map<number, bigint>>();
const seenAsset = new Set<string>();
let pending: Pending[] = [];
let firstT: number | null = null;

function positionOf(asset: string): bigint {
  return positions.get(asset) ?? 0n;
}

function totalHoldings(): bigint {
  let total = cash;
  for (const [asset, qty] of positions) {
    const close = latestClose.get(asset);
    if (qty > 0n && close !== undefined && close > 0n) {
      total += (qty * close) / SCALE;
    }
  }
  return total;
}

function pendingBuySpend(): bigint {
  let sum = 0n;
  for (const order of pending) {
    if (order.kind === "buy") sum += order.spend;
  }
  return sum;
}

// Apply (or expire) pending orders for `asset` now that its candle for
// `step` has arrived: orders decided at step-1 fill at this candle's open;
// older orders never filled (no candle at the next step) and are dropped.
function settlePending(asset: string, step: number, open: bigint): void {
  const remaining: Pending[] = [];
  for (const order of pending) {
    if (order.asset !== asset) {
      remaining.push(order);
      continue;
    }
    if (order.step !== step - 1 || open <= 0n) {
      continue; // expired / unfillable: rejected, no balance change
    }
    if (order.kind === "buy") {
      const qty = (((order.spend * FEE_NUM) / FEE_DEN) * SCALE) / open;
      if (qty > 0n) {
        cash -= order.spend;
        positions.set(asset, positionOf(asset) + qty);
      }
    } else {
      const held = positionOf(asset);
      const qty = order.qty < held ? order.qty : held;
      if (qty > 0n) {
        const proceeds = (((qty * open) / SCALE) * FEE_NUM) / FEE_DEN;
        cash += proceeds;
        positions.set(asset, held - qty);
      }
    }
  }
  pending = remaining;
}

function isHeld(asset: string): boolean {
  if (positionOf(asset) > 0n) {
    // A pending full sell means we are on the way out; treat as not held
    // only once it fills, so a still-held position reports held here.
    return true;
  }
  return pending.some((o) => o.asset === asset && o.kind === "buy");
}

function decide(asset: string, step: number, close: bigint): string {
  const hold = '{"action":"hold"}';

  // Step 0: establish the equal-weight book on each asset's first line.
  if (!seenAsset.has(asset)) {
    seenAsset.add(asset);
    if (step === 0) {
      const pct = INITIAL_PCT[asset];
      if (pct !== undefined) {
        const spend = (totalHoldings() * BigInt(pct)) / 100n;
        if (spend > 0n && spend <= cash - pendingBuySpend()) {
          pending.push({ asset, kind: "buy", step, spend, qty: 0n });
          return `{"action":"buy","pct":${pct}}`;
        }
      }
    }
    return hold;
  }

  // Trend checks only every CHECK_EVERY steps.
  if (step <= 0 || step % CHECK_EVERY !== 0) return hold;

  const history = closeByStep.get(asset);
  const past = history?.get(step - LOOKBACK);
  if (past === undefined || past <= 0n || close <= 0n) return hold;
  const mom = Math.log(Number(close) / Number(past));

  if (isHeld(asset)) {
    if (mom < 0 && positionOf(asset) > 0n) {
      // Sell the whole position: 100% of holdings always covers it.
      pending.push({ asset, kind: "sell", step, spend: 0n, qty: positionOf(asset) });
      return '{"action":"sell","pct":100}';
    }
    return hold;
  }

  if (mom > ENTRY_MOM) {
    const spend = (totalHoldings() * BigInt(REENTRY_PCT)) / 100n;
    if (spend > 0n && spend <= cash - pendingBuySpend()) {
      pending.push({ asset, kind: "buy", step, spend, qty: 0n });
      return `{"action":"buy","pct":${REENTRY_PCT}}`;
    }
  }
  return hold;
}

function handleLine(line: string): string {
  const hold = '{"action":"hold"}';
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return hold;
  }
  if (typeof msg !== "object" || msg === null) return hold;
  const m = msg as Record<string, unknown>;
  const asset = m.asset;
  const t = m.t;
  if (typeof asset !== "string" || typeof t !== "number" || !Number.isFinite(t)) {
    return hold;
  }
  let open: bigint;
  let close: bigint;
  try {
    open = BigInt(String(m.open));
    close = BigInt(String(m.close));
  } catch {
    return hold;
  }
  if (open <= 0n || close <= 0n) return hold;

  if (firstT === null) firstT = t;
  const step = Math.round((t - firstT) / STEP_MS);
  if (step < 0) return hold;

  settlePending(asset, step, open);
  latestClose.set(asset, close);
  let history = closeByStep.get(asset);
  if (history === undefined) {
    history = new Map<number, bigint>();
    closeByStep.set(asset, history);
  }
  history.set(step, close);

  return decide(asset, step, close);
}

// Lockstep stdin/stdout: answer every input line with exactly one line.
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    process.stdout.write(handleLine(line) + "\n");
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim().length > 0) {
    process.stdout.write(handleLine(buffer) + "\n");
    buffer = "";
  }
});
