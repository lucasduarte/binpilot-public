// Keep the editable text intact; normalize only when preparing the operation.
// A comma is a decimal separator, never a thousands separator.
export function decimalAmount(value: string): string {
  const text = value.trim();
  if (!text) return "0";
  if (!/^\d*(?:[.,]\d*)?$/.test(text) || !/\d/.test(text))
    throw new Error("Informe uma quantidade válida, como 0.5 ou 1.25.");
  return text.replace(",", ".").replace(/^\./, "0.").replace(/\.$/, "");
}
