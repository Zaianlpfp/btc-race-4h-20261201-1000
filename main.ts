// btc-race-4h-20261201-1000 — core-satellite scalp v2.
//
// Strategy (validated on the dev window with the kit's exact-engine simulator):
//   CORE: buy 85% of the $1,000 start ($850) on the first scored bar and hold
//   it to the end. On the dev window BTC drifts +290 bps, so the core rides
//   the drift: ~85% of buy-and-hold's +$25.32.
//   SLEEVE: the remaining $150 cash funds $120 dip-buys off the 8-bar high
//   (close >= 8 bps below the high). Each sleeve lot exits at +60 bps,
//   -20 bps, or a 15-bar time stop, and re-enters at least 2 bars after a
//   close. The sleeve bleeds a little per round trip (~-13 bps: a round trip
//   costs ~13 bps against ~2 bps of dip capture) but it is what clears the
//   20-trades-per-240-bars guardrail: ~27.5 filled orders per 240 bars
//   (worst 240-bar block: 24). No sleeve entry in the last 15 bars.
//   The sleeve is $120, not $100, on purpose: a sell must be worth at least
//   $100 at the latest close unless it empties the position, and a $100 lot
//   is worth ~$99.96 after its buy costs — so its stop-loss exits are
//   rejected below_min_notional and the lot gets stuck (v1 graded only
//   36 trades with 1,079 rejections). A $120 lot stays above $100 at every
//   exit (stop-loss value ~$119.70), so every exit executes. The core's 85%
//   leaves $150 cash, so the $120 sleeve always fits and its round-trip
//   bleed (~$0.16) never eats the buffer below the $120 size.
// Dev window (30 Nov 10:00 UTC -> 1 Dec 10:00 UTC, 1,440 bars): +$9.92 net
// PnL, 165 trades (27.5 per 240 bars, worst 240-bar block 24), max drawdown
// 351 bps; buy-and-hold +$25.32 on the same window, 1 trade — but it fails
// the 20-trade guardrail, so it ranks below every entry that meets it and
// takes no prize; no guardrail-meeting design beats it on this window, the
// trade costs alone forbid it. Longer holds / bigger take-profits reach
// ~+$19 but only ~11 trades per 240 bars (guardrail fail).
// v2 revision: sleeve $100 -> $120 with the min-notional fix, exit logic
// extracted to shouldExitSleeve(). No other strategy change.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 150;
const START_USDC = 1000000000n; // 1,000 USDC in quote units (6 decimals)

// v2 parameters. Do not tune without re-running the simulator + grade-local.
const P = {
  corePct: 85, // core notional, % of the start
  sleeveUsd: 120, // sleeve notional per lot, USDC (must stay > $100 + stop-loss)
  lookback: 8, // dip measured off this many bars' high
  dip: 8, // entry dip, bps below the rolling high
  tp: 60, // take-profit, bps above the sleeve lot's cost
  sl: 20, // stop-loss, bps below the sleeve lot's cost
  maxHold: 15, // time stop, bars
  minGap: 2, // bars between a sleeve close and the next sleeve entry
  noEntryLast: 15, // no sleeve entry in the last N bars of the dev window
  devBars: 1440, // dev window length, bars
};

const CORE_NOTIONAL = (START_USDC * BigInt(P.corePct)) / 100n;
const SLEEVE_NOTIONAL = BigInt(P.sleeveUsd) * 1000000n;

// --- indicator state (closes are plain numbers, price_scale 5) ---
const closes: number[] = [];

// --- trade state ---
let barIndex = -1; // scored-window bar counter (0-based); warm-up batches do not count
let coreBought = false;
let sleeveQty = 0n; // qty of the currently held sleeve lot, 0 when flat
let sleeveCost = 0n; // the sleeve lot's cost in quote units (fill value)
let sleeveEntryBar = -1; // bar on which the sleeve lot's buy was decided
let lastSleeveCloseBar = -1e9;
let pendingSleeveBuyBar = -1; // bar on which the outstanding sleeve buy was decided

function rollingHigh(): number | null {
  if (closes.length === 0) return null;
  let hi = -Infinity;
  for (let i = Math.max(0, closes.length - P.lookback); i < closes.length; i++) {
    const v = closes[i];
    if (v !== undefined && v > hi) hi = v;
  }
  return hi;
}

// Exit the sleeve lot when any of these holds: take-profit, stop-loss, or the
// time stop. Reads the module-level bar counter and entry bar.
function shouldExitSleeve(value: bigint, cost: bigint): boolean {
  const tp = value * 10000n >= cost * BigInt(10000 + P.tp);
  const sl = value * 10000n <= cost * BigInt(10000 - P.sl);
  const timeStop = sleeveEntryBar >= 0 && barIndex - sleeveEntryBar >= P.maxHold;
  return tp || sl || timeStop;
}

await runBars({
  onBatch(state, batch) {
    // 1. Fold in the fills of the orders decided on the previous batch.
    //    A rejected sleeve buy clears the pending decision bar so it can
    //    never be attributed to a later fill. A rejected sleeve sell changes
    //    nothing: the lot stays held and the exit is re-evaluated next bar.
    let sawSleeveSellFill = false;
    for (const f of batch.fills) {
      if (f.status === 'rejected' && f.side === 'buy' && f.client_id === `v${pendingSleeveBuyBar}`) {
        pendingSleeveBuyBar = -1;
      }
      if (f.status !== 'filled') continue;
      if (f.client_id === 'core') {
        coreBought = true;
        continue;
      }
      if (f.side === 'buy' && f.client_id.startsWith('v')) {
        sleeveEntryBar = pendingSleeveBuyBar;
        pendingSleeveBuyBar = -1;
        sleeveQty = BigInt(f.qty);
        sleeveCost = (sleeveQty * BigInt(f.price) * 10n ** 6n) / 10n ** 13n;
        continue;
      }
      if (f.side === 'sell' && f.client_id.startsWith('s')) {
        sleeveQty = 0n;
        sleeveCost = 0n;
        sawSleeveSellFill = true;
      }
    }

    // 2. This batch's bar. CBBTC is absent from the batch when the recorder
    //    took no sample that minute: no new close to learn from, no bar to
    //    trade on, so skip the decision (the bar counter does not advance).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) {
      if (sawSleeveSellFill) lastSleeveCloseBar = barIndex;
      return [];
    }
    if (!state.warmingUp) barIndex++;
    closes.push(Number(bar.c));

    const close = BigInt(bar.c);
    if (sawSleeveSellFill) lastSleeveCloseBar = barIndex;

    if (state.warmingUp) return [];

    // 3. Core buy: once, on the first scored bar, 85% of the start.
    if (!coreBought && barIndex === 0) {
      if (state.cash < CORE_NOTIONAL) return [];
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: CORE_NOTIONAL,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: 'core',
        } satisfies BuyInput,
      ];
    }

    // 4. Sleeve exit while holding a lot: take-profit, stop-loss, time stop.
    //    The lot's value is tracked separately from the core: the position
    //    the harness reports mixes core + sleeve into one cost.
    if (sleeveQty > 0n) {
      const value = state.value(SYMBOL, sleeveQty, close);
      if (shouldExitSleeve(value, sleeveCost)) {
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: sleeveQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `s${barIndex}`,
          } satisfies SellInput,
        ];
      }
      return [];
    }

    // 5. Sleeve entry: dip off the rolling high, with the gap and
    //    end-of-window guards. The core's 85% leaves $150 cash; the $120
    //    sleeve always fits, and the round-trip bleed (~$0.16) never eats
    //    the buffer below the $120 size.
    if (barIndex >= P.devBars - P.noEntryLast) return [];
    if (barIndex - lastSleeveCloseBar < P.minGap) return [];
    const hi = rollingHigh();
    if (hi === null) return [];
    const dip = close * 10000n < BigInt(Math.floor(hi)) * BigInt(10000 - P.dip);
    if (!dip) return [];
    if (state.cash < SLEEVE_NOTIONAL) return [];
    pendingSleeveBuyBar = barIndex;
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: SLEEVE_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `v${barIndex}`,
      } satisfies BuyInput,
    ];
  },
});
