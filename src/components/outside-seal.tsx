import { uiText } from "@/lib/i18n";
import { Eye } from "@phosphor-icons/react/dist/ssr";

/** "De fora · Baleia": the position is of a saved wallet, not of the owner
 * (outside-wallet.ts). The words beside the colour, never the colour alone.
 * The name is the owner's own text: it is never translated. */
export function OutsideSeal({ label }: { label: string }) {
  return (
    <span
      className="badge outside-seal"
      title={uiText(
        "Carteira que você acompanha: só leitura, sem ações e fora dos seus totais",
      )}
    >
      <Eye size={13} weight="fill" aria-hidden="true" />
      <span className="outside-seal-text">
        {uiText("De fora")} · {label}
      </span>
    </span>
  );
}
