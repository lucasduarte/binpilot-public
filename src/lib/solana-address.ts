import bs58 from "bs58";

export function solanaAddress(text: string): string | undefined {
  const value = text.trim();
  if (value.length < 32 || value.length > 44) return undefined;
  try {
    const bytes = bs58.decode(value);
    return bytes.length === 32 ? bs58.encode(bytes) : undefined;
  } catch {
    return undefined;
  }
}
