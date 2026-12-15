/** Defaults shared by the panel, the Telegram bot and the engine. */

/** Priority fee ceiling per transaction (lamports) when none was chosen. */
export const DEFAULT_PRIORITY_FEE_LAMPORTS = 50_000;
/** SOL kept in the wallet for network fees and rent when an amount is sized
 * from the balance (the bot's "Máx" chip and its balance check). */
export const ZAP_RESERVE_SOL = 0.02;
