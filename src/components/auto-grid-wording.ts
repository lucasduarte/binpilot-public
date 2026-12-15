/** The engine's Auto Grid messages are shared with the bot, whose button says
 * "Encerrar"; the panel's says "Desligar Auto Grid". This changes only how the
 * panel words them, and only these phrases: any other "encerre" stays. */
const PANEL_WORDS: readonly [RegExp, string][] = [
  [/Encerre o Auto Grid/g, "Desligue o Auto Grid"],
  [/Auto Grid: encerre-o/g, "Auto Grid: desligue-o"],
  [/(Auto Grid fica pausado\.) Encerre-o/g, "$1 Desligue-o"],
  [/Auto Grid encerrado/g, "Auto Grid desligado"],
];
export const panelGridWording = (text: string) =>
  PANEL_WORDS.reduce(
    (result, [phrase, words]) => result.replace(phrase, words),
    text,
  );
