import { formatNumber } from "./display-format";
import { trailingFloor, trailingSchema } from "./position-exit-policy";
import type { ExitTriggerConfig } from "./types";

/** The trailing take profit as the Telegram bot offers it: the chip sets,
 * the values suggested when it is switched on, its validation (the
 * engine's own schema), its short text and the worked example of the TP/SL
 * screen. Pure: every number shown comes from the engine's `trailingFloor`,
 * so the explanation cannot drift from what the monitor does. */

export type TrailingChoice = NonNullable<ExitTriggerConfig["trailing"]>;

/** Profit (%) at which the trailing starts. */
export const TRAIL_ACTIVATION_CHIPS = [5, 8, 10, 15] as const;
/** Share (%) of the highest profit seen that may be given back. */
export const TRAIL_GIVEBACK_CHIPS = [20, 30, 40, 50] as const;
/** Minimum profit (%) the floor never goes under. */
export const TRAIL_LOCK_CHIPS = [2, 3, 5] as const;
/** What the trailing starts with when the owner switches it on. */
export const TRAILING_SUGGESTED: TrailingChoice = {
  activationPercent: 8,
  givebackPercent: 30,
  minLockPercent: 3,
};
export const TRAILING_HINT =
  "Envie ativação, devolução e trava em %, ex.: <code>8 30 3</code> (use - para ficar sem trava).";

/** A number the owner set, as it is saved (never rounded into another
 * value: "99.999" is not shown as "100"). */
const exact = (value: number) =>
  formatNumber(value, { maximumFractionDigits: 6 });
/** A number computed from them (a floor): two decimals are enough. */
const plain = (value: number) =>
  formatNumber(value, { maximumFractionDigits: 2 });
const withSign = (value: number, text: string) =>
  `${value > 0 ? "+" : value < 0 ? "−" : ""}${text}%`;
const signed = (value: number) => withSign(value, plain(Math.abs(value)));
const signedExact = (value: number) => withSign(value, exact(Math.abs(value)));

/** Why the engine refuses this trailing; undefined when it accepts it. The
 * engine's own message when it has one (the minimum lock against the
 * activation), otherwise the limit of the field in plain words. */
export function trailingError(trailing: TrailingChoice): string | undefined {
  const parsed = trailingSchema.safeParse(trailing);
  if (parsed.success) return undefined;
  const issue = parsed.error.issues[0];
  if (issue?.code === "custom" && issue.message) return issue.message;
  switch (issue?.path[0]) {
    case "activationPercent":
      return "A ativação do trailing deve ser maior que 0%.";
    case "givebackPercent":
      return "A devolução do trailing deve ser maior que 0% e menor que 100%.";
    case "minLockPercent":
      return "O lucro mínimo travado não pode ser negativo.";
    default:
      return "Trailing inválido.";
  }
}

/** "trailing +8%": the activation alone, where a line has no room for the
 * rest (the position card). */
export const trailingShortText = (trailing: TrailingChoice) =>
  `trailing ${signedExact(trailing.activationPercent)}`;
/** "trailing +8% (devolve 30%, trava +3%)": activation, share of the peak
 * given back and, when set, the minimum locked profit. */
export const trailingText = (trailing: TrailingChoice) =>
  `trailing ${signedExact(trailing.activationPercent)} (devolve ${exact(trailing.givebackPercent)}%${
    trailing.minLockPercent !== undefined
      ? `, trava ${signedExact(trailing.minLockPercent)}`
      : ""
  })`;

/** The peak the worked example uses: a round profit well past the
 * activation (8 → 14, 10 → 18, 5 → 9). With a fixed take profit in the
 * way, a peak that take profit still allows (half way between the
 * activation and it); undefined when there is none (the take profit is at
 * or under the activation), so the example never describes a path the
 * rule cannot take. */
export function trailingExamplePeak(
  activationPercent: number,
  takeProfitPercent?: number,
) {
  const usual = Math.max(
    Math.round(activationPercent * 1.75),
    Math.floor(activationPercent) + 1,
  );
  if (takeProfitPercent === undefined || usual < takeProfitPercent)
    return usual;
  const between =
    Math.round(((activationPercent + takeProfitPercent) / 2) * 100) / 100;
  return between > activationPercent && between < takeProfitPercent
    ? between
    : undefined;
}

/** The trailing in two plain lines, with an example computed from these
 * very values: when it starts, where the exit floor is at an example peak,
 * and the lowest the floor can ever be. `takeProfitPercent`: the fixed
 * take profit saved with it, which comes first from its level up. Empty
 * for values the engine refuses. */
export function trailingExplained(
  trailing: TrailingChoice,
  takeProfitPercent?: number,
): string[] {
  if (trailingError(trailing)) return [];
  const {
    activationPercent: activation,
    givebackPercent: giveback,
    minLockPercent: lock,
  } = trailing;
  const start = trailingFloor(trailing, activation);
  if (start === undefined) return [];
  // What the giveback alone would set, to tell when the lock is the floor.
  const bare = (at: number) =>
    trailingFloor(
      { activationPercent: activation, givebackPercent: giveback },
      at,
    )!;
  const lowest =
    lock === undefined
      ? ""
      : bare(activation) < lock
        ? ` (a trava de lucro mínimo; sem ela seria ${signed(bare(activation))})`
        : bare(activation) === lock
          ? ` (igual à trava de ${signedExact(lock)})`
          : ` (a trava de ${signedExact(lock)} não chega a ser usada: o piso já começa acima dela)`;
  const caveat =
    "O piso é onde a saída dispara; a venda pode render um pouco menos.";
  const peak = trailingExamplePeak(activation, takeProfitPercent);
  const floor = peak === undefined ? undefined : trailingFloor(trailing, peak);
  if (peak === undefined || floor === undefined)
    return [
      `📈 Trailing: liga em ${signedExact(activation)}, mas o TP de ${signedExact(takeProfitPercent!)} ${
        takeProfitPercent! < activation
          ? "vem antes disso"
          : takeProfitPercent === activation
            ? "dispara nesse mesmo ponto"
            : "sai logo acima, quase sem espaço entre os dois"
      }: o trailing só age se o TP não disparar.`,
      `Se chegar a ligar, o piso começa em ${signed(start)}${lowest} e só sobe. ${caveat}`,
    ];
  const example =
    lock !== undefined && bare(peak) < lock
      ? `sai se cair para ${signed(floor)} (a trava de lucro mínimo; devolver ${exact(giveback)}% do pico daria ${signed(bare(peak))})`
      : `sai se cair para ${signed(floor)} (devolve ${exact(giveback)}% do pico)`;
  const capped =
    takeProfitPercent !== undefined && peak !== trailingExamplePeak(activation)
      ? ` Acima disso, o TP de ${signedExact(takeProfitPercent)} sai antes.`
      : "";
  return [
    `📈 Trailing: liga em ${signedExact(activation)}. Se o lucro chegar a ${signed(peak)}, ${example}.${capped}`,
    `Depois de ligado, o piso só sobe e nunca fica abaixo de ${signed(start)}${lowest}. ${caveat}`,
  ];
}

/** Typed values keep at most this many decimals: what is typed is what is
 * shown and what is saved. */
export const TRAILING_DECIMALS =
  "Use no máximo duas casas decimais em cada valor do trailing.";

/** The typed answer "<ativação> <devolução> [trava|-]" (e.g. "8 30 3"). */
export function parseTrailingArgs(
  tokens: string[],
): { ok: true; value: TrailingChoice } | { ok: false; error?: string } {
  if (tokens.length !== 2 && tokens.length !== 3) return { ok: false };
  const clean = (token: string) =>
    token.replace(",", ".").replace(/%$/, "").replace(/^\+/, "");
  const number = (token: string) =>
    /^\d+(\.\d+)?$/.test(clean(token)) ? Number(clean(token)) : undefined;
  const [activation, giveback] = tokens.map(number);
  const lock =
    tokens[2] === undefined || tokens[2] === "-"
      ? undefined
      : number(tokens[2]);
  if (
    activation === undefined ||
    giveback === undefined ||
    (tokens[2] !== undefined && tokens[2] !== "-" && lock === undefined)
  )
    return { ok: false };
  if (tokens.some((token) => token !== "-" && /\.\d{3,}$/.test(clean(token))))
    return { ok: false, error: TRAILING_DECIMALS };
  const value: TrailingChoice = {
    activationPercent: activation,
    givebackPercent: giveback,
    ...(lock !== undefined ? { minLockPercent: lock } : {}),
  };
  const error = trailingError(value);
  return error ? { ok: false, error } : { ok: true, value };
}
