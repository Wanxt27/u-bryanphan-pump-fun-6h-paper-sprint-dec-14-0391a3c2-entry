# Arus Pagi

A deterministic pump.fun paper-replay momentum bot for the
[make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
bounty "Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid".

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Wanxt27/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Wanxt27/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry/reward.svg)

Strategy: ride coins that already hold at least 50 SOL of real reserve and
are being lifted by a broad crowd — price up at least 30% over the trailing
300 slots (or 16% over 120), buy-dominated recent flow, at least 12 distinct
buyers, and no creator sell into the move. Tickets stay just under the
per-reply size cap, at most 0.6 SOL. Exits are mechanical: +25% take-profit,
-15% stop-loss, a trailing stop that arms at +25% and fires after a 15%
giveback from the peak, and a 1000-slot time stop. On the kit's dev window
this graded +0.579 SOL net over 22 coins with 4.5% max drawdown. Paper money
only; the bot is a pure function of the hello/batch stream, so two executions
produce identical orders.

Run: `node main.ts` (Node 22+, speaks agent-fun/replay/v2 on stdin/stdout).
