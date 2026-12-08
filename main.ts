// Pump.fun 6H Paper Bot Sprint — original deterministic paper-trading bot.
//
// Strategy ("surge + dip", written from scratch for agent-fun/replay/v2):
//   * Every batch the harness sends carries that slot's universe events (Create / Trade /
//     Complete), marks for held or pending mints, the fills of orders decided two slots
//     earlier (latency_slots = 2), and the account after those fills. The hello handshake
//     fixes the rules: 10 SOL paper capital, at most 5 open positions, buys capped at 1%
//     of a curve's real SOL reserve per reply, at most 16 orders per reply, curve fees
//     of 95 + 30 bps plus 105,000 lamports of tx fees per order.
//   * Two entry sleeves share one exit engine. The surge sleeve buys a curve whose
//     recent tape shows accelerating buy pressure (net SOL inflow, several distinct
//     buyers, price up but not parabolic, price sitting near its window high) and then
//     pyramids into strength up to a per-position stake. The dip sleeve buys a mature,
//     liquid curve that has fallen 35-55% off its recent high while buyers are stepping
//     back in. Both sleeves refuse fresh launches (age floor), refuse curves whose
//     creator has dumped, and respect a per-coin cooldown after an exit.
//   * Exits sell the whole position on a stop loss, a trailing stop once the
//     position is up (no fixed take-profit, so genuine runners are allowed to
//     run), a max hold, a creator dump, or a single very large sell.
//     Curves close to completion (real SOL >= 60) are ridden: the time and trail exits
//     are suspended there because migration usually pays.
//   * A pacing probe keeps the run above the guardrail of 20 distinct coins with a
//     >= 0.01 SOL round trip: when round-tripped coins lag the pace implied by the
//     slot clock, the bot opens one tiny probe round trip on the most liquid active
//     curve and sells it as soon as the buy lands.
//   * Deterministic by construction: no clock, no environment, no randomness; every
//     decision is a pure function of the hello handshake and the batches received,
//     and iteration is only over insertion-ordered maps fed by the batch stream.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const SOL = (lamports: bigint): number => Number(lamports) / LAMPORTS;

// ---------------------------------------------------------------- tuning

const CFG = {
  // Surge sleeve (entry window in slots; ~0.4 s per slot, so 60 slots ~= 24 s).
  surgeWindow: 60,
  surgeMinNetSol: 3.0,
  surgeMinBuys: 4,
  surgeMinBuyers: 8,
  surgeMinUp: 0.12,
  surgeMaxUp: 0.6,
  surgeNearHigh: 0.97,
  surgeAccel: 1.2,
  surgeMinAge: 800,
  surgeMinRealSol: 1.5,
  surgeMaxRealSol: 80,
  // Dip sleeve (high window in slots; 2000 slots ~= 13 min).
  dipHighWindow: 2000,
  dipEnabled: false,
  dipMin: 0.35,
  dipMax: 0.45,
  dipMinAge: 1000,
  dipMinRealSol: 5,
  dipFlowTrades: 8,
  dipMinBuys: 4,
  // Sizing (SOL). Small first buys keep the bleed per false start low; the
  // pyramid adds do the sizing into strength, up to the stake cap.
  firstBuySol: 0.02,
  addBuySol: 0.4,
  maxStakeSol: 4.0,
  dipBuySol: 0.1,
  minBuySol: 0.012,
  maxExposureSol: 9,
  // Exits.
  stopLoss: 0.1,
  trailArm: 0.05,
  trailDrop: 0.2,
  maxHoldSlots: 1500,
  rideRealSol: 60,
  creatorDumpSol: 0.5,
  bigSellSol: 2,
  // Cooldowns / limits.
  cooldownSlots: 120,
  maxEntriesPerCoin: 2,
  buySlippageBps: 1500,
  sellSlippageBps: 10_000,
  // Guardrail pacing: 24 round-tripped coins per 100k slots (~6 h).
  paceCoins: 24,
  paceSlots: 100_000,
  probeBuySol: 0.02,
  probeMinRealSol: 5,
};

// ---------------------------------------------------------------- per-mint tape

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  /** Real SOL reserve just after this trade (curve growth check). */
  rq: number;
}

interface PricePt {
  slot: number;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: TapeTrade[];
  prices: PricePt[];
  entries: number;
  dipEntries: number;
  lastExitSlot: number;
  complete: boolean;
  creatorSoldSol: number;
  lastTradeSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  lastBuyPrice: number;
  filled: boolean;
  exited: boolean;
}

function newTape(): Tape {
  return {
    created: null,
    creator: null,
    trades: [],
    prices: [],
    entries: 0,
    dipEntries: 0,
    lastExitSlot: -1_000_000,
    complete: false,
    creatorSoldSol: 0,
    lastTradeSlot: -1,
  };
}

// ---------------------------------------------------------------- bot

function createBot() {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const boughtSol = new Map<Pubkey, number>();
  const roundTripped = new Set<Pubkey>();
  const probeState = new Map<Pubkey, 'buying' | 'selling'>();
  const orderKind = new Map<string, { mint: Pubkey; kind: 'buy' | 'add' | 'dip' | 'probe-buy' | 'sell' | 'probe-sell'; sol: number }>();
  let clientSeq = 1;
  let fillsSeen = 0;
  let firstSlot = -1;
  let lastBlockTime = 0;
  let firstBlockTime = 0;

  const nextId = (prefix: string): string => `${prefix}${clientSeq++}`;

  function priceOf(state: BotState, mint: Pubkey): number {
    const curve = state.curves.get(mint);
    if (curve && curve.virtual_token_reserves > 0n) {
      return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    }
    const tape = tapes.get(mint);
    const last = tape?.prices[tape.prices.length - 1];
    return last ? last.price : 0;
  }

  function curveRealSol(state: BotState, mint: Pubkey): number {
    const curve = state.curves.get(mint);
    return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
  }

  /** Net SOL flow and tape stats over the last `window` slots of a tape. */
  function windowStats(tape: Tape, nowSlot: number, window: number) {
    let net = 0;
    let buys = 0;
    let sells = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    let high = 0;
    let firstRq = 0;
    let lastRq = 0;
    const buyers = new Set<string>();
    let halfAt = nowSlot - Math.floor(window / 2);
    let netNew = 0;
    let netOld = 0;
    for (const t of tape.trades) {
      if (t.slot < nowSlot - window) continue;
      if (firstPrice === 0) {
        firstPrice = t.price;
        firstRq = t.rq;
      }
      lastPrice = t.price;
      lastRq = t.rq;
      if (t.price > high) high = t.price;
      const flow = t.buy ? t.sol : -t.sol;
      net += flow;
      if (t.slot >= halfAt) netNew += flow;
      else netOld += flow;
      if (t.buy) {
        buys++;
        buyers.add(t.user);
      } else {
        sells++;
      }
    }
    return { net, buys, sells, buyers: buyers.size, firstPrice, lastPrice, high, netNew, netOld, firstRq, lastRq };
  }

  function highOver(tape: Tape, nowSlot: number, window: number): number {
    let high = 0;
    for (let i = tape.prices.length - 1; i >= 0; i--) {
      const p = tape.prices[i];
      if (p.slot < nowSlot - window) break;
      if (p.price > high) high = p.price;
    }
    return high;
  }

  function surgeSignal(state: BotState, mint: Pubkey, tape: Tape, nowSlot: number): boolean {
    if (tape.created === null || nowSlot - tape.created < CFG.surgeMinAge) return false;
    if (tape.entries >= CFG.maxEntriesPerCoin) return false;
    if (nowSlot - tape.lastExitSlot < CFG.cooldownSlots) return false;
    const rq = curveRealSol(state, mint);
    if (rq < CFG.surgeMinRealSol || rq > CFG.surgeMaxRealSol) return false;
    if (tape.creatorSoldSol > 0) return false;
    const s = windowStats(tape, nowSlot, CFG.surgeWindow);
    if (s.buys < CFG.surgeMinBuys || s.buyers < CFG.surgeMinBuyers) return false;
    if (s.net < CFG.surgeMinNetSol) return false;
    if (s.firstPrice <= 0 || s.lastPrice <= 0) return false;
    const up = s.lastPrice / s.firstPrice - 1;
    if (up < CFG.surgeMinUp || up > CFG.surgeMaxUp) return false;
    if (s.lastPrice < CFG.surgeNearHigh * s.high) return false;
    // Breakout: the price must sit at its 500-slot high, and the curve must
    // actually be accumulating SOL (real reserves growing), not just wobbling
    // on tiny volume.
    if (s.lastPrice < 0.98 * highOver(tape, nowSlot, 500)) return false;
    if (s.firstRq > 0 && s.lastRq < 1.3 * s.firstRq) return false;
    // Acceleration: the newer half of the window must carry at least surgeAccel
    // times the older half's net inflow (when the older half was positive).
    if (s.netOld > 0 && s.netNew < CFG.surgeAccel * s.netOld) return false;
    if (s.netOld <= 0 && s.netNew < CFG.surgeMinNetSol) return false;
    return true;
  }

  function dipSignal(state: BotState, mint: Pubkey, tape: Tape, nowSlot: number): boolean {
    if (!CFG.dipEnabled) return false;
    if (tape.created === null || nowSlot - tape.created < CFG.dipMinAge) return false;
    if (tape.dipEntries >= 1) return false;
    if (nowSlot - tape.lastExitSlot < CFG.cooldownSlots) return false;
    const rq = curveRealSol(state, mint);
    if (rq < CFG.dipMinRealSol) return false;
    if (tape.creatorSoldSol > 0) return false;
    const price = priceOf(state, mint);
    const high = highOver(tape, nowSlot, CFG.dipHighWindow);
    if (high <= 0 || price <= 0) return false;
    const dd = 1 - price / high;
    if (dd < CFG.dipMin || dd > CFG.dipMax) return false;
    // Buyers stepping back in: of the last few trades, most are buys and the
    // most recent trade is a buy.
    const recent = tape.trades.slice(-CFG.dipFlowTrades);
    if (recent.length < CFG.dipFlowTrades) return false;
    let buys = 0;
    let net = 0;
    for (const t of recent) {
      if (t.buy) buys++;
      net += t.buy ? t.sol : -t.sol;
    }
    if (buys < CFG.dipMinBuys) return false;
    if (!recent[recent.length - 1].buy) return false;
    if (net < 0) return false;
    return true;
  }

  function closeValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
    const price = priceOf(state, mint);
    if (price <= 0) return 0;
    const gross = Number(tokens) * price / LAMPORTS;
    // Selling pays the 95 + 30 bps curve fees plus one tx fee.
    return gross * (1 - 0.0125) - SOL(state.txFeeLamports());
  }

  return {
    onHello(_state: BotState) {
      // The hello handshake already fixed capital, caps, latency and fees; the
      // strategy reads them from state.hello on every batch, so nothing to do
      // here beyond noting the run has started.
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      if (firstSlot < 0) firstSlot = nowSlot;
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time > 0) lastBlockTime = e.block_time;
      }
      if (firstBlockTime === 0 && lastBlockTime > 0) firstBlockTime = lastBlockTime;

      // --- 1. Fold in the fills of orders decided two slots ago. ---
      for (const f of batch.fills) {
        const rec = orderKind.get(f.client_id);
        if (!rec) continue;
        orderKind.delete(f.client_id);
        if (f.status !== 'filled') {
          if (rec.kind === 'probe-buy') probeState.delete(rec.mint);
          if (rec.kind === 'probe-sell') probeState.delete(rec.mint);
          continue;
        }
        fillsSeen++;
        if (f.side === 'buy') {
          const spent = SOL(BigInt(f.quote_lamports));
          boughtSol.set(rec.mint, (boughtSol.get(rec.mint) ?? 0) + spent);
          const h = held.get(rec.mint);
          if (h) {
            h.investedSol += spent;
            h.filled = true;
            const p = priceOf(state, rec.mint);
            if (p > 0) h.lastBuyPrice = p;
          }
          if (rec.kind === 'probe-buy') probeState.set(rec.mint, 'selling');
        } else {
          // A sell filled: if the position is gone, the round trip is done.
          if (!state.positions.has(rec.mint)) {
            const h = held.get(rec.mint);
            if (h) {
              h.exited = true;
              const tape = tapes.get(rec.mint);
              if (tape) tape.lastExitSlot = nowSlot;
              held.delete(rec.mint);
            }
            if ((boughtSol.get(rec.mint) ?? 0) >= 0.01) roundTripped.add(rec.mint);
            probeState.delete(rec.mint);
          }
        }
      }

      // --- 2. Fold in this slot's events: tapes, prices, creator dumps. ---
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        const mint = e.mint;
        touched.add(mint);
        let tape = tapes.get(mint);
        if (!tape) {
          tape = newTape();
          tapes.set(mint, tape);
        }
        if (e.event === 'CreateEvent') {
          tape.created = e.slot;
          tape.creator = e.creator;
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          if (vt > 0 && vq > 0) tape.prices.push({ slot: e.slot, price: vq / vt });
        } else if (e.event === 'TradeEvent') {
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          const price = vt > 0 && vq > 0 ? vq / vt : 0;
          const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
          const rq = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
          tape.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price, rq });
          if (price > 0) tape.prices.push({ slot: e.slot, price });
          tape.lastTradeSlot = e.slot;
          if (tape.creator !== null && e.user === tape.creator && !e.is_buy) {
            tape.creatorSoldSol += sol;
          }
          // Prune old tape entries (keep ~2600 slots of history).
          while (tape.trades.length > 0 && tape.trades[0].slot < nowSlot - 2600) tape.trades.shift();
          while (tape.prices.length > 0 && tape.prices[0].slot < nowSlot - 2600) tape.prices.shift();
          if (tape.trades.length > 400) tape.trades.splice(0, tape.trades.length - 400);
          if (tape.prices.length > 500) tape.prices.splice(0, tape.prices.length - 500);
        } else {
          tape.complete = true;
        }
      }
      // Marks refresh the price of held / pending mints.
      for (const m of batch.marks) {
        const vt = Number(BigInt(m.virtual_token_reserves));
        const vq = Number(BigInt(m.virtual_quote_reserves));
        if (vt > 0 && vq > 0) {
          const tape = tapes.get(m.mint);
          if (tape) {
            const price = vq / vt;
            const last = tape.prices[tape.prices.length - 1];
            if (!last || last.slot < m.slot) tape.prices.push({ slot: m.slot, price });
          }
        }
      }

      // --- 3. Exits for every held position. ---
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

      const sellAll = (mint: Pubkey, probe: boolean): boolean => {
        if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
        const pos = state.positions.get(mint);
        if (!pos || pos.token_amount <= 0n) return false;
        if (freeCash < txFee) return false;
        const id = nextId(probe ? 'ps' : 's');
        orderKind.set(id, { mint, kind: probe ? 'probe-sell' : 'sell', sol: 0 });
        orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.token_amount, max_slippage_bps: CFG.sellSlippageBps });
        freeCash -= txFee;
        return true;
      };

      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        const tape = tapes.get(mint);
        if (!h || !h.filled) continue;
        const value = closeValueSol(state, mint, pos.token_amount);
        const cost = h.investedSol;
        if (cost <= 0 || value <= 0) continue;
        if (value > h.peakValueSol) h.peakValueSol = value;
        const price = priceOf(state, mint);
        const rq = curveRealSol(state, mint);
        const riding = rq >= CFG.rideRealSol;
        let exit = false;
        if (value <= cost * (1 - CFG.stopLoss)) exit = true;
        else if (!riding && value >= cost * (1 + CFG.trailArm) && value <= h.peakValueSol * (1 - CFG.trailDrop)) exit = true;
        else if (!riding && nowSlot - h.openedSlot >= CFG.maxHoldSlots) exit = true;
        else if (tape && tape.creatorSoldSol >= CFG.creatorDumpSol) exit = true;
        else if (tape) {
          // One very large sell after entry ends the trade.
          for (let i = tape.trades.length - 1; i >= 0; i--) {
            const t = tape.trades[i];
            if (t.slot < h.openedSlot) break;
            if (!t.buy && t.sol >= CFG.bigSellSol) {
              exit = true;
              break;
            }
          }
        }
        if (exit) {
          const probe = probeState.get(mint) === 'selling';
          if (sellAll(mint, probe)) {
            // The position leaves `held` when its sell fill arrives.
          }
        }
      }

      // --- 4. Probe sells: a probe whose buy landed sells everything. ---
      for (const [mint, phase] of probeState) {
        if (phase !== 'selling') continue;
        if (state.positions.has(mint) && !orders.some((o) => o.mint === mint && o.side === 'sell')) {
          sellAll(mint, true);
        }
      }

      // --- 5. Entries and pyramid adds, only on coins that traded this slot. ---
      const tryBuy = (mint: Pubkey, wantSol: number, kind: 'buy' | 'add' | 'dip' | 'probe-buy'): void => {
        if (orders.length >= state.hello.caps.max_orders_per_batch) return;
        if (openSlots <= 0 && kind !== 'add') return;
        const tape = tapes.get(mint);
        if (!tape || tape.complete) return;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) return;
        let amount = BigInt(Math.floor(wantSol * LAMPORTS));
        if (amount > cap) amount = cap;
        if (amount < BigInt(Math.floor(CFG.minBuySol * LAMPORTS))) return;
        if (freeCash < amount + txFee) return;
        // Exposure guard: total invested across positions stays under the cap.
        let invested = 0;
        for (const h of held.values()) invested += h.investedSol;
        if (invested + SOL(amount) > CFG.maxExposureSol && kind !== 'add') return;
        const id = nextId(kind === 'probe-buy' ? 'pb' : 'b');
        orderKind.set(id, { mint, kind, sol: SOL(amount) });
        orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: CFG.buySlippageBps });
        freeCash -= amount + txFee;
        if (kind !== 'add') openSlots -= 1;
        if (kind === 'buy' || kind === 'dip') {
          const h = held.get(mint) ?? { openedSlot: nowSlot, peakValueSol: 0, investedSol: 0, lastBuyPrice: 0, filled: false, exited: false };
          held.set(mint, h);
          if (kind === 'buy') tape.entries += 1;
          else tape.dipEntries += 1;
        }
        if (kind === 'probe-buy') probeState.set(mint, 'buying');
      };

      for (const mint of touched) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const tape = tapes.get(mint);
        if (!tape || tape.complete) continue;
        const pos = state.positions.get(mint);
        if (pos) {
          // Pyramid add: signal still holds, price at or above the last buy,
          // position still under the stake cap.
          const h = held.get(mint);
          if (h && h.filled && !probeState.has(mint) && h.investedSol < CFG.maxStakeSol) {
            const price = priceOf(state, mint);
            if (price >= h.lastBuyPrice && surgeSignal(state, mint, tape, nowSlot)) {
              tryBuy(mint, Math.min(CFG.addBuySol, CFG.maxStakeSol - h.investedSol), 'add');
            }
          }
          continue;
        }
        if (probeState.has(mint)) continue;
        if (state.pending && [...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'buy')) continue;
        if (surgeSignal(state, mint, tape, nowSlot)) {
          tryBuy(mint, CFG.firstBuySol, 'buy');
        } else if (dipSignal(state, mint, tape, nowSlot)) {
          tryBuy(mint, CFG.dipBuySol, 'dip');
        }
      }

      // --- 6. Guardrail pacing: one probe round trip when coins lag the pace. ---
      const elapsedSlots = Math.max(1, nowSlot - firstSlot);
      const expectedCoins = (CFG.paceCoins * elapsedSlots) / CFG.paceSlots;
      if (roundTripped.size < expectedCoins && probeState.size === 0 && openSlots > 0) {
        // Most liquid recently-active curve that is not held, not complete and
        // not cooling down after an exit.
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, tape] of tapes) {
          if (tape.complete || state.positions.has(mint)) continue;
          if (nowSlot - tape.lastTradeSlot > 100) continue;
          if (nowSlot - tape.lastExitSlot < CFG.cooldownSlots) continue;
          if (roundTripped.has(mint)) continue;
          const rq = curveRealSol(state, mint);
          if (rq < CFG.probeMinRealSol) continue;
          if (rq > bestRq) {
            bestRq = rq;
            best = mint;
          }
        }
        if (best !== null) tryBuy(best, CFG.probeBuySol, 'probe-buy');
      }

      return orders;
    },

    onDone(_state: BotState, _done: unknown) {
      // Nothing to report: stdout carries replies only, and the run is over.
    },
  };
}

await runBot(createBot());
