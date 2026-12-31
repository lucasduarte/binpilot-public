<p align="center"><img src="public/icons/icon-192.png" alt="" width="74"></p>

# BinPilot Community

[Português (Brasil)](README.pt-BR.md) · [Quick start](#quick-start) · [Wallets](#wallets) · [Automation](#automation) · [Troubleshooting](#troubleshooting)

Run a local terminal for Meteora DLMM liquidity positions on Solana. Scan pools, compare strategies, manage positions and track realized and unrealized PnL. The browser displays the dashboard. A separate engine runs on your computer, so enabled automations can keep working when the tab is closed.

**v1.3.0** · English and Brazilian Portuguese · Node.js 24 · Windows and Linux · SQLite

<!-- demo:start -->
https://github.com/user-attachments/assets/642607f2-0e15-496c-a18b-7675f6085ede

<p align="center"><sub>One-minute tour, no sound. All tokens, wallets, prices and results in the video and in the screenshots are made up. There is also a video of the <a href="#telegram">Telegram bot</a>.</sub></p>
<!-- demo:end -->

> [!WARNING]
> The default network is **Solana mainnet-beta**. Signing a transaction can move real funds. Start with the scanner and the separate simulator. Verify token addresses and use a dedicated wallet before enabling a strategy. Execution, fill prices, returns and recovery are never guaranteed.

<!-- screens:start -->
## Screenshots

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/en-dashboard.webp" alt="Dashboard with the summary of the open positions and the first position card"><br><sub><b>Dashboard.</b> Capital, PnL, fees and range of every open position.</sub></td>
<td width="50%" valign="top"><img src="docs/media/en-position.webp" alt="SOL/ORBIT position card with the range chart next to the price chart"><br><sub><b>Position card.</b> Result in SOL and in dollars, with the range beside the price chart.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/en-scanner.webp" alt="Scanner table with volume, liquidity, fees and score of each pool"><br><sub><b>Scanner.</b> Pools by volume, liquidity, fees and age.</sub></td>
<td width="50%" valign="top"><img src="docs/media/en-open-position.webp" alt="Open position window with the deposit step and the range drawn on the price chart"><br><sub><b>Open position.</b> Set the range and see it on the price.</sub></td>
</tr>
</table>

<details>
<summary>More screenshots</summary>

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/en-auto-grid.webp" alt="Automations tab of a position with the Auto Grid numbers and controls"><br><sub><b>Auto Grid.</b> Rebalances, closed cycles, average cost and controls.</sub></td>
<td width="50%" valign="top"><img src="docs/media/en-ladder.webp" alt="Ladder split into three positions, with the range and SOL of each part"><br><sub><b>Ladder.</b> One range below the price split into several positions.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/en-performance.webp" alt="Performance page with the daily calendar and the cumulative PnL"><br><sub><b>Performance.</b> Realized results by day and by week.</sub></td>
<td width="50%" valign="top"><img src="docs/media/en-simulator.webp" alt="Simulator comparing a range with holding the tokens over three days"><br><sub><b>Simulator.</b> A range tested on past candles against holding the tokens.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/en-wallets.webp" alt="Wallets page with followed wallets and their open positions by pool"><br><sub><b>Wallets.</b> Public wallets you follow and their open positions.</sub></td>
</tr>
</table>

</details>
<!-- screens:end -->

## Quick start

Install [Node.js 24](https://nodejs.org/) with npm and [Git](https://git-scm.com/). Run these commands as your regular user on the computer that will run BinPilot. On Windows, use PowerShell and substitute `npm.cmd` if PowerShell blocks `npm.ps1`.

```sh
node --version
git clone https://github.com/lucasduarte/binpilot-public.git
cd binpilot-public
npm ci
npm run build
```

Check that the first command prints `v24.x`. Keep development dependencies installed because the engine uses `tsx` at runtime. If you downloaded a ZIP, extract the entire project, including `vendor/`, and run the last two commands from the folder containing `package.json`.

### Start two processes

In the first terminal, start the engine.

```sh
npm run engine
```

Open another terminal in the same folder and start the dashboard.

```sh
npm start
```

Open [BinPilot](http://127.0.0.1:3000) and check [Services](http://127.0.0.1:3000/services) for a running engine. Try the [scanner](http://127.0.0.1:3000/scanner) before connecting a wallet. The app creates an empty local database on first run. No example trades, credentials or database import are required.

- Keep both processes on loopback. The dashboard uses port `3000`. The engine listens on `3477` for the dashboard. Only open the dashboard URL in your browser.
- For daily use, repeat the two start commands. To stop a manual session, press `Ctrl+C` once in each terminal and wait for shutdown.
- Closing a tab leaves the engine running. Stopping the engine interrupts monitoring. Neither action closes an on-chain position.

### Language

The dashboard opens in English by default, regardless of your browser language. Use **EN / PT** in the header or **System → Settings → Language**. The browser stores the choice locally and synchronizes it across tabs on the same origin. Legacy Portuguese links still work.

The engine has an independent language for unattended notifications, Telegram button labels and PnL cards. It defaults to English. For Portuguese, add this line to `.env.local` in the project root and restart the engine.

```dotenv
BINPILOT_LANGUAGE=pt-BR
```

Use `en` for English. Telegram command names, callback IDs, addresses and transaction inputs keep their existing formats. Some provider errors, diagnostics, historical entries and dynamically assembled messages can appear in their original language. English translations include machine-assisted drafts. Verify amounts, currencies, addresses and limits before signing.

## Wallets

Click **Connect** in the header and choose how to sign.

| Mode | Setup | Signing |
| --- | --- | --- |
| External wallet | Connect a browser extension that supports Solana Wallet Standard. | Review connection requests, messages and transactions in the extension. The extension holds the wallet key. |
| Local vault | Choose **Local vault → Import key file**. | The engine can sign requested operations and authorized rules while the vault is unlocked. |

### Local vault

1. Prepare a dedicated wallet file on the engine computer. The importer accepts a base58 Solana key or a JSON array of 32 or 64 bytes. Recovery phrases are unsupported.
2. Enter the **absolute file path** and create a strong local password. Never paste a private key into the path field.
3. Select **Encrypt and use file**. Check the public address, protect the original and keep an independent recovery backup.
4. Unlock the vault after restarting the engine. Automatic unlock is off initially. Read the warning in **Services → Vault** before enabling it.

Windows automatic unlock uses DPAPI tied to the current user. Linux uses a key file in the local user account. Software running as that user may be able to sign. Leave automatic unlock disabled on shared computers. Check the vault and automation states in **Services** before leaving the machine unattended.

## Connections and integrations

Open [Settings](http://127.0.0.1:3000/settings). Changing protected credentials from the dashboard requires an unlocked vault and may prompt for the password. Extension users can set connection values locally before starting the engine.

| Integration | Purpose |
| --- | --- |
| Solana RPC | The public endpoint is available initially. For frequent use, configure a dedicated endpoint on the intended network and monitor its quota. |
| Jupiter | Prices, quotes and supported swap routes. Availability depends on the API key, wallet mode and session. |
| Solana Tracker | Additional scanner data, including holder concentration and bundles where available. |
| Telegram, Discord and webhook | Optional alerts. Telegram commands require separate pairing. |
| Claude Code | Optional manual reshape analysis from Performance. Review what you share before using an authenticated local CLI. |

### Optional environment variables

Create `.env.local` only if needed. Use one `NAME=value` per line and restart the processes after editing. Connection settings saved in the dashboard take precedence over the equivalent environment values.

| Variable | Purpose |
| --- | --- |
| `BINPILOT_LANGUAGE` | Engine messages, `en` or `pt-BR`. |
| `SOLANA_RPC_URL` | Solana RPC endpoint. |
| `JUPITER_API_KEY` | Jupiter API key. |
| `SOLANA_TRACKER_API_KEY` | Solana Tracker key. |
| `TERMINAL_DATA_DIR` | SQLite, settings, engine control and logs. Defaults to `data/` in the project folder. |
| `TERMINAL_VAULT_PATH` | Optional absolute path for the encrypted vault. |
| `BINPILOT_STATE_DIR` | Separate directory for Linux automatic unlock state. |
| `BINPILOT_ENGINE_PORT` | Local engine port. Defaults to `3477`. |
| `BINPILOT_V1_EXECUTION` | Experimental. `adaptive` lets the local vault group opening and deposit steps when a simulation shows lower fees. Defaults to `off`. |
| `BINPILOT_JITO_ADAPTIVE` | Experimental. `on` lowers the dynamic Jito tip of ordinary reshapes after healthy confirmations. Defaults to `off`. |
| `BINPILOT_RESHAPE_RETRY` | Experimental. `on` rebuilds a reshape once when the price moved before it landed. A failed attempt can cost a fee. Defaults to `off`. |

Never put a wallet private key or vault password in this file. Use the same absolute paths for both processes. Changing a directory does not migrate existing data. BinPilot uses local SQLite and does not require `DATABASE_URL`.

### Telegram

Under **Settings → Notifications**, enter your own bot token and destination chat ID. Leave commands disabled for alerts only. For remote controls, enable **Accept commands from my number**, save your phone number with its country code and send `/start` in a private chat with your bot. Follow the contact prompt and confirm the pairing in the dashboard. To revoke access, unpair and disable commands.

Send `/menu` to see the open positions. From there you can:

- **Follow a position.** One message shows the result in SOL and in dollars, the range, the break-even price and the pending fees.
- **Open one.** Paste a token address and choose the pool, the shape, the range and the amount. The review comes with a picture of the range.
- **Act on it.** Zap Out, reshape, claim fees, set TP/SL and turn automations on or off.
- **Get notices.** A finished TP/SL brings the realized result, the PnL card and **Open again**, which prepares the same opening for review. You can also set a reminder on a position and get a notice when the free SOL is running low for network fees.

Anything that moves funds shows a review and waits for **Execute**, unless you turn on **Quick mode** in the bot settings.

<!-- telegram-demo:start -->
<p align="center"><a href="https://github.com/lucasduarte/binpilot-public/releases/download/v1.3.0/binpilot-telegram-en.mp4"><img src="docs/media/en-telegram.webp" alt="Telegram chat with the BinPilot bot showing one position with its result, range and buttons" width="100%"></a><br><sub>Click to get the video of the bot at work, 75 seconds, no sound. The chat was recreated with the bot's own messages and made-up data.</sub></p>
<!-- telegram-demo:end -->

Notifications can contain wallet and operation details. Verify each destination. Keep wallet files, passwords, API tokens and raw logs out of chats and issue reports.

## Dashboard guide

| Page | What to do there |
| --- | --- |
| [Dashboard](http://127.0.0.1:3000/) | View capital, range, bins, fees and PnL. Each card shows the break-even price, the result at each price and the pool liquidity behind your bins, with the range in market cap, dollars or SOL. |
| [Scanner](http://127.0.0.1:3000/scanner) | Search by token and filter by liquidity, volume, fees/TVL, bin step, concentration and bundles. Compare 2 to 4 pools side by side. |
| [Simulator](http://127.0.0.1:3000/simulator) | Compare strategies using available data. Results are estimates. |
| [Performance](http://127.0.0.1:3000/performance) | Review realized results, the calendar and closed positions. Open one to see its range, entry, exit and rebalances over the candles. |
| [Wallets](http://127.0.0.1:3000/wallets) and [Smart](http://127.0.0.1:3000/smart) | Track public addresses and movements. Up to 3 saved wallets can also appear on the Dashboard and in Telegram, always read only. Copying creates a separate position with its own costs. |
| [Alerts](http://127.0.0.1:3000/alerts) | Review notices and monitored conditions. |
| [History](http://127.0.0.1:3000/history) | Inspect transaction stages, signatures, failures and pending operations. |
| [Services](http://127.0.0.1:3000/services) | Check the engine and vault. Pause, resume or disable rules. |
| [Logs](http://127.0.0.1:3000/terminal) | Inspect execution events and diagnostics. |
| [Settings](http://127.0.0.1:3000/settings) | Configure connections, submission, priority fees, scanner keys and notifications. |

## Managing a position

1. **Check the pool.** Verify the token mints, quote asset, fees, liquidity and transfer restrictions.
2. **Choose a distribution.** Spot, Curve, Bid-Ask and mixed presets spread liquidity differently. Bin step determines price spacing. Check the effective range after rounding.
3. **Set capital and range.** The 1h, 4h, 24h and 7d buttons fill the range with the lowest and highest price of that period. Verify the funded side for a single-sided deposit. **SOL only, range on both sides** deposits SOL below the price and leaves the bins above it empty, so a later reshape can spread the tokens you bought up to the top of the range. An out-of-range position may earn no trading fees. Reserve SOL for network and account costs. A range requiring new bin arrays may need to be narrower.
4. **Check the outcome.** Before the review, **Result by price** shows what the position would be worth at each token price, without future fees. The worst case is the result with the price at the bottom of the range.
5. **Submit and monitor.** Quick actions can start immediately. One operation can involve several transactions. Check progress and signatures in History.
6. **Reshape if needed.** Reshape redistributes liquidity inside the existing range. Fast reshape uses the saved preset. Block mode can execute in separate stages and applies the distribution within each block.
7. **Verify the exit.** Closing a position and converting tokens are separate outcomes. Zap Out attempts to combine withdrawal and swap when possible. If it runs in stages, check both the close and the final balance before retrying a sale in any app.

Each SOL position shows its result in dollars and in SOL. The two can have opposite signs because the dollar result uses the price on the day of each deposit and withdrawal. Choose **SOL** or **USD** on a card to set how that position counts in the summary.

PnL depends on the selected unit, prices, deposits, withdrawals and reconciled events. A pending reading is different from a zero return. Coverage can be partial. Performance uses its own reporting period.

## Automation

The engine needs power, connectivity, provider capacity and signing access. A saved rule can remain pending while the vault is locked. A price can move past the trigger between checks. After a restart, verify the vault and each rule in **Services**.

- **Take profit and stop loss** use position PnL in the rule's currency. Verify the percentage, exit action and unit. SOL and USD targets may trigger at different times. You get a notice when a rule cannot read its position. An exit the network refuses is built again with fresh data, and it can still fail.
- **Range tracking** can move an eligible position while waiting for entry. Check the trigger distance and costs per move.
- **Auto Grid and dual Auto Grid** can reshape or reposition liquidity. Check thresholds, cooldowns and behavior on each side before enabling them. **Room above the price** keeps empty bins above the current price every time the range is rebuilt.
- **Claims, reinvestment and sweeps** can move assets. Automatic sweeping starts disabled and may sell eligible wallet balances from outside a position. Review the **Do not sell** list.
- **Pause and cancel** can stop future stages. Already submitted transactions may still confirm. Check completed stages before resuming a partial operation.

## Background startup

Stop manual processes first. Keep the installation folder in place. Choose one install command.

| Command | Effect |
| --- | --- |
| `npm run engine:install` | Start the engine at user login. |
| `npm run engine:install -- --with-ui` | Include the already built dashboard. |
| `npm run engine:status` | Check installation status. |
| `npm run engine:stop` | Request engine shutdown. |
| `npm run engine:uninstall` | Remove startup registration. |

Windows uses Task Scheduler. Linux uses systemd user services where available. In WSL2, install dependencies and run the commands inside the distribution. Startup and vault unlock are independent choices.

## Local files and privacy

| Location | Contents |
| --- | --- |
| `data/terminal.db` | SQLite operations, states and rules. |
| `data/server-settings.json` | Settings and integration credentials. Keep private. |
| `data/engine.json` | Local engine control information. Keep private. |
| `data/logs/` | Diagnostics that may identify wallets or positions. |
| `~/.binpilot-community/wallet-vault.json` | Encrypted vault when created. On Windows, look under the user profile. |
| `~/.local/state/binpilot-community/` | Linux automatic unlock state, subject to XDG configuration. |
| Browser storage | Preferences, language, filters and session state. A manually opened position may have a temporary signer in the active tab. |

There is no central community history database. External providers may receive public addresses, market queries and signed transactions. Optional integrations receive information required for their features.

Stop the engine cleanly before copying the data folder for a consistent backup. Store the vault and recovery material separately. Never publish a used installation folder. Before uninstalling, disable the intended rules, remove any startup registration, stop the processes and preserve backups. Deleting the app leaves blockchain positions open.

## Updating

Choose a maintenance window with no pending operations. Account for the monitoring interruption. Stop the dashboard and engine, back up your data, then run the following from the project folder.

```sh
git pull --ff-only
npm ci
npm run build
```

Restart both processes and check Services, the vault and your active rules.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Dashboard cannot reach the engine | Check `npm run engine`, the configured port and data paths in both processes. |
| Port already in use | Check for an existing startup installation with `npm run engine:status`. Avoid launching a second engine against the same state. |
| Empty portfolio or disabled settings | Check the selected wallet, connection, authentication and vault state. |
| Rate limits or missing market data | Check provider quotas, API keys, network and RPC endpoint. Allow time before retrying. |
| Pending or partial transaction | Inspect signatures, balances and stages in History before retrying. |
| Engine alerts still in English | Set `BINPILOT_LANGUAGE=pt-BR` in the engine environment and restart it. The browser selector controls only the dashboard. |

Use `npm run logs` or `npm run logs:report -- --since 24h` locally. Redact identifying details before sharing excerpts.

## Development

Use `npm run dev` instead of `npm start` for the UI and keep the engine separate. Run `npm run typecheck` and `npm run build` before publishing.

- `src/app/` contains routes and the local engine bridge.
- `src/components/` contains dashboard pages, dialogs and controls.
- `src/lib/` contains Solana and Meteora integration, transaction planning, SQLite, the vault and automation services.
- `src/lib/i18n/` contains the language helpers and English catalog. Keep Portuguese source phrases as keys and translate display text only. Keep callback identifiers, addresses, user input and signing logic outside the catalog.
- `scripts/` contains launchers and utilities. `public/` contains icons and card art. `vendor/` contains the local bigint dependency.

## License and credits

This community edition is published for inspection and local use. No general license is included. Third-party components retain their own terms. See [Third-party notices](THIRD_PARTY_NOTICES.md).
