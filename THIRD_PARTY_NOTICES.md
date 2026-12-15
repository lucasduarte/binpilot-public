# Third-party notices

## Meteora DLMM SDK

The account mapping and instruction construction in `src/lib/reshape-instructions.ts` are adapted from `rebalancePosition` in `@meteora-ag/dlmm` 1.9.14. The local adapter omits the SDK's preliminary compute simulation and applies the application's explicit deposit, withdrawal and range protections.

Source: https://github.com/MeteoraAg/dlmm-sdk/tree/main/ts-client

The upstream package metadata identifies the author as **McSam** and the license as **ISC**: https://github.com/MeteoraAg/dlmm-sdk/blob/main/ts-client/package.json. The installed package contains no separate copyright notice or license file.

ISC license terms:

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

## Helius SDK

The dynamic Jito tip in `src/lib/jito-tip-floor.ts` (landed-tip floor from `https://bundles.jito.wtf/api/v1/bundles/tip_floor`, floor-versus-minimum choice) and the Helius Sender transport in `src/lib/transaction-delivery.ts` (endpoint, `swqos_only` routing, Sender tip accounts, tier minimum tips, `skipPreflight: true` / `maxRetries: 0`, `/ping` warm-up) are reimplemented from `fetchTipFloor.ts`, `determineTip.ts`, `sendViaSender.ts` and `types.ts` in helius-labs/helius-sdk. No source file was copied; the tip-account addresses and minimums are protocol data documented there.

Source: https://github.com/helius-labs/helius-sdk

MIT License

Copyright (c) 2025 Helius Blockchain Technologies, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Mangolana

The opt-in multi-endpoint broadcast in `src/lib/transaction-delivery.ts` (`broadcastRaw`: the same signed bytes sent to the primary RPC and backup connections) adapts the backup-connection fan-out idea of `src/transactions.ts` in blockworks-foundation/mangolana. The implementation is new: preflight-rejected bytes never fan out and confirmation stays on the primary RPC.

Source: https://github.com/blockworks-foundation/mangolana — package metadata license: **ISC** (terms as reproduced in the Meteora DLMM SDK section above).

## Other references (no code adapted)

- Jito bundle status taxonomy (`Invalid` / `Pending` / `Failed` / `Landed`, and the block-engine `Rejected` / `Dropped` results in jito-labs/jito-ts, Apache-2.0) informed the bundle supervision in `src/lib/jito-rejection.ts`; only documented status names are used.
- The wider compute margin for swap legs in `src/lib/transaction-optimization.ts` was inspired by the idea in mgalihpp/auto-rebalance-dlmm-bot (no license; idea only, no code, different constants).

## Automation safety ideas (reimplemented, no code copied)

The following features reimplement ideas from MIT/Apache-2.0 projects; no source code was copied:

- Rolling realized-PnL halt and per-pool churn cap (`src/lib/automation-safety.ts`, `src/lib/range-follow-budget.ts`), gas/fee-pace gate for rebalances (`followCostGate`) and per-type/per-position notification cooldown keys (`src/lib/notify.ts`): ideas from **irfndi/prism-liquidity-agent** (`engine/pnl-halt.ts`, `engine/churn-guard.ts`, `engine/risk-service.ts` `evaluateGasGate`, `engine/alert-service.ts` `cooldownKey`), MIT License.
- Trailing profit floor and out-of-range exit fuses, including the downside-only variant (`src/lib/position-exit-policy.ts`), and HMAC-SHA256 signed webhook delivery (`src/lib/notify.ts`): ideas from **pgen0x/azimuth** (`dlmm_monitor.py` `trailing_floor_pct`, `MAX_OOR_MINUTES`, `OOR_DOWNSIDE_MAX_MINUTES`; `internal/webhook/forwarder.go`), MIT License.
- Pool TVL drain measured against the peak of the observation window (`evaluateTvlDrain`): idea from **crycriM/dlmm-bot** (`risk_dlmm.py`), Apache License 2.0.

## English catalog

Initial English translations were drafted locally with the [Argos Translate Portuguese–English model 1.9](https://argos-net.com/v1/translate-pt_en-1_9.argosmodel) and edited for BinPilot. The model and translation tools are not bundled with this repository.
