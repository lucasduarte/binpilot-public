export type PnlMemeMood = "bullish" | "sad" | "neutral";

export function pnlMemeMood(pnl?: number): PnlMemeMood {
  if (pnl === undefined || !Number.isFinite(pnl) || pnl === 0) return "neutral";
  return pnl > 0 ? "bullish" : "sad";
}

export type PnlMeme = {
  id: string;
  name: string;
  path: string;
  caption: string;
  mood: PnlMemeMood;
};

export const PNL_MEMES: readonly PnlMeme[] = [
  {
    id: "doge-trofeu",
    name: "Doge · trofeu",
    caption: "RESPEITA O RESULTADO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/doge-trofeu.png",
  },
  {
    id: "doge-foguete",
    name: "Doge · foguete",
    caption: "O PAI TÁ ON",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/doge-foguete.png",
  },
  {
    id: "doge-cheems",
    name: "Doge · cheems",
    caption: "EU ERA FELIZ E NÃO SABIA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/doge-cheems.png",
  },
  {
    id: "doge-not-stonks",
    name: "Doge · not stonks",
    caption: "ERA PRA SUBIR",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/doge-not-stonks.png",
  },
  {
    id: "pepe-rei",
    name: "Pepe · rei",
    caption: "HOJE EU SOU O MERCADO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/pepe-rei.png",
  },
  {
    id: "pepe-abraco",
    name: "Pepe · abraco",
    caption: "OBRIGADO PELAS FEES",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/pepe-abraco.png",
  },
  {
    id: "pepe-copo",
    name: "Pepe · copo",
    caption: "SÓ MAIS UM APORTE",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/pepe-copo.png",
  },
  {
    id: "pepe-chuva",
    name: "Pepe · chuva",
    caption: "O GRÁFICO CHOROU JUNTO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/pepe-chuva.png",
  },
  {
    id: "chad-calma",
    name: "Chad · calma",
    caption: "EU NEM OLHEI O GRÁFICO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/chad-calma.png",
  },
  {
    id: "chad-peso",
    name: "Chad · peso",
    caption: "CARREGUEI O PNL",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/chad-peso.png",
  },
  {
    id: "chad-lagrima",
    name: "Chad · lagrima",
    caption: "ATÉ OS FORTES CHORAM",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/chad-lagrima.png",
  },
  {
    id: "chad-cadeira",
    name: "Chad · cadeira",
    caption: "HOJE EU FUI O EXIT",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/chad-cadeira.png",
  },
  {
    id: "harold-sorriso",
    name: "Harold · sorriso",
    caption: "DESSA VEZ O SORRISO É REAL",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/harold-sorriso.png",
  },
  {
    id: "harold-ferias",
    name: "Harold · ferias",
    caption: "FINALMENTE POSSO DESCANSAR",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/harold-ferias.png",
  },
  {
    id: "harold-notebook",
    name: "Harold · notebook",
    caption: "TÁ TUDO ÓTIMO SIM",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/harold-notebook.png",
  },
  {
    id: "harold-joinha",
    name: "Harold · joinha",
    caption: "SORRINDO POR EDUCAÇÃO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/harold-joinha.png",
  },
  {
    id: "cachorro-fine-extintor",
    name: "This is fine · extintor",
    caption: "AGORA TÁ TUDO BEM",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/cachorro-fine-extintor.png",
  },
  {
    id: "cachorro-fine-cafe",
    name: "This is fine · cafe",
    caption: "LUCRO COM CAFÉ",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/cachorro-fine-cafe.png",
  },
  {
    id: "cachorro-fine-fogo",
    name: "This is fine · fogo",
    caption: "TÁ TUDO SOB CONTROLE",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/cachorro-fine-fogo.png",
  },
  {
    id: "cachorro-fine-cinzas",
    name: "This is fine · cinzas",
    caption: "RESTOU O CAFÉ",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/cachorro-fine-cinzas.png",
  },
  {
    id: "gato-joinha",
    name: "Gato de reação · joinha",
    caption: "PODE PRINTAR",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/gato-joinha.png",
  },
  {
    id: "gato-salada",
    name: "Gato de reação · salada",
    caption: "HOJE EU COMI O MERCADO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/gato-salada.png",
  },
  {
    id: "gato-chorando",
    name: "Gato de reação · chorando",
    caption: "TÔ BEM CONFIA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/gato-chorando.png",
  },
  {
    id: "gato-prato",
    name: "Gato de reação · prato",
    caption: "CADÊ MEU SOL",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/gato-prato.png",
  },
  {
    id: "success-kid-punho",
    name: "Success Kid · punho",
    caption: "EU SABIA",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/success-kid-punho.png",
  },
  {
    id: "success-kid-medalha",
    name: "Success Kid · medalha",
    caption: "PRIMEIRO LUCRO A GENTE GUARDA",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/success-kid-medalha.png",
  },
  {
    id: "success-kid-areia",
    name: "Success Kid · areia",
    caption: "ERA SÓ CASTELO DE AREIA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/success-kid-areia.png",
  },
  {
    id: "success-kid-cofrinho",
    name: "Success Kid · cofrinho",
    caption: "MEU PRIMEIRO PREJUÍZO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/success-kid-cofrinho.png",
  },
  {
    id: "roll-safe-cabeca",
    name: "Roll Safe · cabeca",
    caption: "ESTRATÉGIA MEU PARCEIRO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/roll-safe-cabeca.png",
  },
  {
    id: "roll-safe-xadrez",
    name: "Roll Safe · xadrez",
    caption: "JOGANDO XADREZ",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/roll-safe-xadrez.png",
  },
  {
    id: "roll-safe-erro",
    name: "Roll Safe · erro",
    caption: "O PLANO ERA OUTRO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/roll-safe-erro.png",
  },
  {
    id: "roll-safe-manual",
    name: "Roll Safe · manual",
    caption: "EU PENSEI ERRADO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/roll-safe-manual.png",
  },
  {
    id: "nazare-conta",
    name: "Nazaré · conta",
    caption: "A CONTA FECHOU",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/nazare-conta.png",
  },
  {
    id: "nazare-oculos",
    name: "Nazaré · oculos",
    caption: "CALCULEI CADA CENTAVO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/nazare-oculos.png",
  },
  {
    id: "nazare-calculo",
    name: "Nazaré · calculo",
    caption: "ESSA CONTA NÃO FECHA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/nazare-calculo.png",
  },
  {
    id: "nazare-papel",
    name: "Nazaré · papel",
    caption: "CADÊ O DINHEIRO DAQUI",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/nazare-papel.png",
  },
  {
    id: "travolta-palmas",
    name: "Travolta · palmas",
    caption: "ACHOU QUE EU IA VENDER",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/travolta-palmas.png",
  },
  {
    id: "travolta-maleta",
    name: "Travolta · maleta",
    caption: "TÁ AQUI O RESULTADO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/travolta-maleta.png",
  },
  {
    id: "travolta-sumiu",
    name: "Travolta · sumiu",
    caption: "UÉ CADÊ A LIQUIDEZ",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/travolta-sumiu.png",
  },
  {
    id: "travolta-vazio",
    name: "Travolta · vazio",
    caption: "A MALETA TÁ VAZIA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/travolta-vazio.png",
  },
  {
    id: "leo-brinde",
    name: "Brinde do Leo · brinde",
    caption: "UM BRINDE AO REALIZADO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/leo-brinde.png",
  },
  {
    id: "leo-risada",
    name: "Brinde do Leo · risada",
    caption: "EU FALEI OU NÃO FALEI",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/leo-risada.png",
  },
  {
    id: "leo-ultimo-gole",
    name: "Brinde do Leo · ultimo gole",
    caption: "UM BRINDE AO QUE SOBROU",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/leo-ultimo-gole.png",
  },
  {
    id: "leo-oscar",
    name: "Brinde do Leo · oscar",
    caption: "NEM O PRINT SALVOU",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/leo-oscar.png",
  },
  {
    id: "bean-ursinho",
    name: "Mr. Bean · ursinho",
    caption: "DEU CERTO SEM QUERER",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/bean-ursinho.png",
  },
  {
    id: "bean-bolso",
    name: "Mr. Bean · bolso",
    caption: "ACHEI MAIS UM LUCRO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/bean-bolso.png",
  },
  {
    id: "bean-moeda",
    name: "Mr. Bean · moeda",
    caption: "SOBROU ISSO AQUI",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/bean-moeda.png",
  },
  {
    id: "bean-teddy",
    name: "Mr. Bean · teddy",
    caption: "O TEDDY TAMBÉM PERDEU",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/bean-teddy.png",
  },
  {
    id: "capivara-spa",
    name: "Capivara · paz",
    caption: "PAZ DE QUEM REALIZOU",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/capivara-spa.png",
  },
  {
    id: "guaxinim-bau",
    name: "Guaxinim · tesouro",
    caption: "HOJE NÃO TEM EXPEDIENTE",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/guaxinim-bau.png",
  },
  {
    id: "pinguim-sorvete",
    name: "Pinguim · caiu",
    caption: "EU APERTEI O BOTÃO ERRADO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/pinguim-sorvete.png",
  },
  {
    id: "hamster-carteira",
    name: "Hamster · liso",
    caption: "NEM PRA UM LANCHINHO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/hamster-carteira.png",
  },
  {
    id: "pato-foguete",
    name: "Pato · decolou",
    caption: "SAÍ NO TOPO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/pato-foguete.png",
  },
  {
    id: "axolote-coroa",
    name: "Axolote · rei",
    caption: "TÔ DE BOA COM O GREEN",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/axolote-coroa.png",
  },
  {
    id: "preguica-chuva",
    name: "Preguiça · chuva",
    caption: "HOJE EU APRENDI",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/preguica-chuva.png",
  },
  {
    id: "gato-astronauta",
    name: "Gato · perdido",
    caption: "A RAMPA ERA PRO OUTRO LADO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/gato-astronauta.png",
  },
  {
    id: "caranguejo-trofeu",
    name: "Caranguejo · campeão",
    caption: "PINÇAS DE DIAMANTE",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/caranguejo-trofeu.png",
  },
  {
    id: "coruja-genio",
    name: "Coruja · gênio",
    caption: "ESTUDEI E DEU CERTO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/coruja-genio.png",
  },
  {
    id: "lontra-boia",
    name: "Lontra · furou",
    caption: "A TEORIA ERA LINDA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/lontra-boia.png",
  },
  {
    id: "coelho-cenoura",
    name: "Coelho · prejuízo",
    caption: "A TRILHA DO PREJUÍZO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/coelho-cenoura.png",
  },
  {
    id: "tatu-disco",
    name: "Tatu · festa",
    caption: "IMAGINA ESSE LUCRO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/tatu-disco.png",
  },
  {
    id: "bob-esponja-garcom",
    name: "Bob Esponja · garcom",
    caption: "SERVINDO RESULTADO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/bob-esponja-garcom.png",
  },
  {
    id: "raposa-cafe",
    name: "Raposa · madrugada",
    caption: "FORAM SÓ CINCO MINUTOS",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/raposa-cafe.png",
  },
  {
    id: "urso-pote",
    name: "Urso · acabou",
    caption: "NÃO ERA PRA ACONTECER",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/urso-pote.png",
  },
  {
    id: "sapo-calculadora",
    name: "Sapo · calculou",
    caption: "NÃO SEI COMO MAS DEU",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/sapo-calculadora.png",
  },
  {
    id: "patrick-rei",
    name: "Patrick · rei",
    caption: "O REI DO ACASO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/patrick-rei.png",
  },
  {
    id: "patrick-pedra",
    name: "Patrick · pedra",
    caption: "VOLTEI PRA MINHA PEDRA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/patrick-pedra.png",
  },
  {
    id: "lagarto-balanco",
    name: "Lagarto · tombo",
    caption: "UM MAIS UM DEU ZERO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/lagarto-balanco.png",
  },
  {
    id: "squidward-rico",
    name: "Lula Molusco · rico",
    caption: "FINALMENTE RECONHECERAM",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/squidward-rico.png",
  },
  {
    id: "squidward-arte",
    name: "Lula Molusco · arte",
    caption: "ISSO É UMA OBRA DE ARTE",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/squidward-arte.png",
  },
  {
    id: "squidward-janela",
    name: "Lula Molusco · janela",
    caption: "TODO MUNDO GANHOU MENOS EU",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/squidward-janela.png",
  },
  {
    id: "squidward-clarinete",
    name: "Lula Molusco · clarinete",
    caption: "EU DEVIA TER FICADO QUIETO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/squidward-clarinete.png",
  },
  {
    id: "cachorro-iate",
    name: "Cachorro · férias",
    caption: "CAPITÃO DO GREEN",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/cachorro-iate.png",
  },
  {
    id: "cavalo-medalha",
    name: "Cavalo · venceu",
    caption: "DISPAREI NA FRENTE",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/cavalo-medalha.png",
  },
  {
    id: "porquinho-cofre",
    name: "Porquinho · quebrado",
    caption: "AGORA EU CHORO DE VERDADE",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/porquinho-cofre.png",
  },
  {
    id: "panda-miojo",
    name: "Panda · fim do mês",
    caption: "O MIOJO VIROU LUXO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/panda-miojo.png",
  },
  {
    id: "polvo-brinde",
    name: "Polvo · brinde",
    caption: "MAS ISSO NÃO É PROBLEMA MEU",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/polvo-brinde.png",
  },
  {
    id: "kermit-festa",
    name: "Kermit · festa",
    caption: "PODE COMEMORAR",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/kermit-festa.png",
  },
  {
    id: "kermit-capuz",
    name: "Kermit · capuz",
    caption: "EU CONTRA MINHAS DECISÕES",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/kermit-capuz.png",
  },
  {
    id: "kermit-copo-frio",
    name: "Kermit · copo frio",
    caption: "O CHÁ ESFRIOU JUNTO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/kermit-copo-frio.png",
  },
  {
    id: "flamingo-patins",
    name: "Flamingo · deslizando",
    caption: "DESLIZANDO NO GREEN",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/flamingo-patins.png",
  },
  {
    id: "bode-danca",
    name: "Bode · alegria",
    caption: "A FAMÍLIA VAI COMER BEM",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/bode-danca.png",
  },
  {
    id: "pombo-boleto",
    name: "Pombo · conta chegou",
    caption: "O BOLETO VEIO VOANDO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/pombo-boleto.png",
  },
  {
    id: "foca-sofa",
    name: "Foca · derrota",
    caption: "EU VOU EXPLICAR",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/foca-sofa.png",
  },
  {
    id: "lois-orgulho",
    name: "Lois · orgulho",
    caption: "EU AVISEI QUE IA DAR CERTO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/lois-orgulho.png",
  },
  {
    id: "lois-contas",
    name: "Lois · contas",
    caption: "PAGUEI ATÉ AS CONTAS",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/lois-contas.png",
  },
  {
    id: "lois-olhar",
    name: "Lois · olhar",
    caption: "NEM COMEÇA A EXPLICAR",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/lois-olhar.png",
  },
  {
    id: "lois-mesa",
    name: "Lois · mesa",
    caption: "EU DEVIA TER GUARDADO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/lois-mesa.png",
  },
  {
    id: "dewey-teclado",
    name: "Dewey · teclado",
    caption: "EU SÓ APERTEI AQUI",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/dewey-teclado.png",
  },
  {
    id: "dewey-dinheiro",
    name: "Dewey · dinheiro",
    caption: "NINGUÉM ESPERAVA NADA",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/dewey-dinheiro.png",
  },
  {
    id: "dewey-olhar",
    name: "Dewey · olhar",
    caption: "EU NÃO ENTENDI NADA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/dewey-olhar.png",
  },
  {
    id: "dewey-lanche",
    name: "Dewey · lanche",
    caption: "ERA O DINHEIRO DO LANCHE",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/dewey-lanche.png",
  },
  {
    id: "reese-musculo",
    name: "Reese · musculo",
    caption: "FOI TUDO CALCULADO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/reese-musculo.png",
  },
  {
    id: "reese-chef",
    name: "Reese · chef",
    caption: "COZINHEI ESSE LUCRO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/reese-chef.png",
  },
  {
    id: "reese-ideia",
    name: "Reese · ideia",
    caption: "EU ACHEI QUE ERA UMA BOA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/reese-ideia.png",
  },
  {
    id: "reese-pote",
    name: "Reese · pote",
    caption: "SUMIU TUDO",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/reese-pote.png",
  },
  {
    id: "malcolm-genio",
    name: "Malcolm · genio",
    caption: "SER GÊNIO TEM VANTAGENS",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/malcolm-genio.png",
  },
  {
    id: "malcolm-camera",
    name: "Malcolm · camera",
    caption: "EU SABIA DESDE O COMEÇO",
    mood: "bullish",
    path: "/images/pnl/collection-v2/bullish/malcolm-camera.png",
  },
  {
    id: "malcolm-injusto",
    name: "Malcolm · injusto",
    caption: "A VIDA É INJUSTA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/malcolm-injusto.png",
  },
  {
    id: "malcolm-calculadora",
    name: "Malcolm · calculadora",
    caption: "O GÊNIO ERROU A CONTA",
    mood: "sad",
    path: "/images/pnl/collection-v2/sad/malcolm-calculadora.png",
  },
];

// Consume a shuffled deck so every meme gets a turn before any repeats.
// A fresh deck also avoids repeating the image just displayed.
export function shufflePnlMemes(
  random: () => number = Math.random,
  previousId?: string,
  mood?: PnlMemeMood,
): PnlMeme[] {
  const deck = PNL_MEMES.filter((meme) => !mood || meme.mood === mood);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  if (deck.length > 1 && deck[0].id === previousId) {
    [deck[0], deck[1]] = [deck[1], deck[0]];
  }
  return deck;
}

const images = new Map<string, Promise<HTMLImageElement>>();
const maxCachedImages = 6;
export function loadPnlMeme(path: string): Promise<HTMLImageElement> {
  const cached = images.get(path);
  if (cached) {
    images.delete(path);
    images.set(path, cached);
    return cached;
  }
  const pending = new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () =>
      reject(new Error("Não foi possível carregar o meme do card."));
    image.src = path;
  });
  images.set(path, pending);
  while (images.size > maxCachedImages)
    images.delete(images.keys().next().value!);
  void pending.catch(() => {
    if (images.get(path) === pending) images.delete(path);
  });
  return pending;
}
