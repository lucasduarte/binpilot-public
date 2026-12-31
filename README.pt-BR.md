<p align="center"><img src="public/icons/icon-192.png" alt="" width="74"></p>

# BinPilot Community

[English](README.md)

Terminal local em português e inglês para acompanhar pools e gerenciar posições de liquidez da Meteora DLMM na Solana. O painel roda no navegador. O motor roda no seu computador e mantém as automações enquanto a aba estiver fechada.

**Versão 1.3.0** · Node.js 24 · Windows e Linux · SQLite · [Instalação](#instalação) · [Carteira](#escolha-como-assinar) · [Automações](#automações) · [Solução de problemas](#solução-de-problemas)

<!-- demo:start -->
https://github.com/user-attachments/assets/406d3463-5d3a-4d7e-9bda-02b2a9468f6e

<p align="center"><sub>Passeio de um minuto, sem som. Todos os tokens, carteiras, preços e resultados do vídeo e das telas são fictícios. Há também um vídeo do <a href="#telegram">bot do Telegram</a>.</sub></p>
<!-- demo:end -->

> [!WARNING]
> A rede padrão é **Solana mainnet-beta**. Operações assinadas podem movimentar fundos reais. O simulador é uma tela separada. Comece explorando o scanner, confira os endereços dos tokens e use uma carteira dedicada antes de ativar qualquer estratégia. Não há garantia de execução, preço, retorno ou recuperação de fundos.

<!-- screens:start -->
## Telas

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/pt-dashboard.webp" alt="Painel com o resumo das posições abertas e o primeiro card"><br><sub><b>Painel.</b> Capital, PnL, taxas e faixa de cada posição aberta.</sub></td>
<td width="50%" valign="top"><img src="docs/media/pt-position.webp" alt="Card da posição SOL/ORBIT com o gráfico da faixa ao lado do gráfico de preço"><br><sub><b>Card da posição.</b> Resultado em SOL e em dólar, com a faixa ao lado do preço.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/pt-scanner.webp" alt="Tabela do Scanner com volume, liquidez, taxas e score de cada pool"><br><sub><b>Scanner.</b> Pools por volume, liquidez, taxas e idade.</sub></td>
<td width="50%" valign="top"><img src="docs/media/pt-open-position.webp" alt="Janela Abrir posição na etapa de depósito, com a faixa desenhada no gráfico de preço"><br><sub><b>Abrir posição.</b> Defina a faixa e veja onde ela fica no preço.</sub></td>
</tr>
</table>

<details>
<summary>Mais telas</summary>

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/pt-auto-grid.webp" alt="Aba Automações de uma posição com os números e os controles do Auto Grid"><br><sub><b>Auto Grid.</b> Rebalanceamentos, ciclos fechados, custo médio e controles.</sub></td>
<td width="50%" valign="top"><img src="docs/media/pt-ladder.webp" alt="Escada dividida em três posições, com a faixa e o SOL de cada parte"><br><sub><b>Escada.</b> Uma faixa abaixo do preço dividida em várias posições.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/pt-performance.webp" alt="Página Desempenho com o calendário diário e o PnL acumulado"><br><sub><b>Desempenho.</b> Resultado realizado por dia e por semana.</sub></td>
<td width="50%" valign="top"><img src="docs/media/pt-simulator.webp" alt="Simulador comparando uma faixa com segurar os tokens por três dias"><br><sub><b>Simulador.</b> Uma faixa testada em velas passadas contra segurar os tokens.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/pt-wallets.webp" alt="Página Carteiras com as carteiras seguidas e as posições abertas por pool"><br><sub><b>Carteiras.</b> Carteiras públicas que você segue e as posições abertas delas.</sub></td>
</tr>
</table>

</details>
<!-- screens:end -->

## Instalação

Use [Node.js 24](https://nodejs.org/) com npm e [Git](https://git-scm.com/). No Windows, use o PowerShell. Se ele bloquear `npm.ps1`, substitua `npm` por `npm.cmd`. No Linux, use sua conta normal, sem `sudo`. Instale as dependências na máquina onde vai rodar o bot.

```sh
node --version
git clone https://github.com/lucasduarte/binpilot-public.git
cd binpilot-public
npm ci
npm run build
```

O primeiro comando deve indicar `v24.x`. Mantenha as dependências de desenvolvimento instaladas. O motor usa `tsx` em tempo de execução. O repositório inclui a dependência local em `vendor/`. Quem preferir baixar o ZIP deve extrair a pasta inteira e abrir o terminal na pasta com `package.json`.

### Inicie em dois terminais

**Terminal 1** · Na pasta do projeto, inicie o motor.

```sh
npm run engine
```

**Terminal 2** · Abra outro terminal na mesma pasta e inicie o painel.

```sh
npm start
```

Abra **[http://127.0.0.1:3000](http://127.0.0.1:3000)**. Em [Serviços](http://127.0.0.1:3000/servicos), confira se o motor está online. Para ver as pools, abra o [Scanner](http://127.0.0.1:3000/scanner). É normal não ter posições, histórico local ou proteções ativas na primeira inicialização.

- A instalação começa vazia. O motor cria o SQLite automaticamente. Não precisa importar banco, baixar dados de exemplo nem criar um arquivo de ambiente para iniciar.
- Para abrir de novo no dia a dia, repita os dois comandos de inicialização. Para encerrar uma execução manual, pressione `Ctrl+C` uma vez em cada terminal e aguarde a saída.
- O painel usa `127.0.0.1:3000`. O motor usa `127.0.0.1:3477` e atende ao painel. Abra apenas a porta do painel no navegador. Mantenha as duas portas restritas à própria máquina.
- Use uma única instância do motor por pasta de dados. Não compartilhe a instalação ou a conta do sistema com terceiros.

## Idioma

O painel abre em inglês por padrão, independentemente do idioma do navegador. Selecione **PT / EN** na barra superior ou em **Sistema → Configurações → Idioma**. A preferência fica neste navegador e é sincronizada entre abas da mesma origem. Os endereços antigos em português continuam funcionando.

O motor funciona independentemente do navegador. Para receber notificações, botões do Telegram e cards gerados pelo motor em português, defina `BINPILOT_LANGUAGE=pt-BR` em `.env.local` e reinicie o motor. O padrão é `en`. Comandos, identificadores e dados das transações são mantidos. Algumas mensagens dinâmicas, registros antigos e erros dos provedores podem aparecer no idioma de origem. A tradução para inglês teve apoio de tradução automática. Confira os valores e os limites antes de assinar.

## Escolha como assinar

| Modo | Como usar | O que esperar |
| --- | --- | --- |
| Carteira externa | Clique em **Carteira → Carteira externa** e conecte uma extensão compatível com Solana Wallet Standard. | Aprove na extensão as solicitações de conexão, mensagem e transação. A extensão mantém a chave da carteira. |
| Cofre local | Clique em **Carteira → Cofre local → Importar arquivo de chave**. | O motor pode assinar as operações solicitadas e executar regras autorizadas com o cofre aberto. |

### Cofre local

1. Use um arquivo local de uma carteira dedicada. O importador aceita uma chave Solana em base58 ou um vetor JSON de 32 ou 64 bytes. Frases de recuperação não são aceitas.
2. Informe o **caminho absoluto** do arquivo no computador do motor e crie uma senha local forte. Não cole uma chave no campo de caminho.
3. Clique em **Criptografar e usar arquivo**. Confira se o endereço público exibido é o esperado. Proteja a cópia original e mantenha uma forma de recuperação independente do computador.
4. Depois de reiniciar o motor, desbloqueie com a senha. A abertura automática começa desligada. Para ativá-la, leia o aviso em **Serviços → Cofre → Abrir sozinho ao iniciar o engine**.

No Windows, a abertura automática usa DPAPI vinculada ao usuário. No Linux, ela depende de um arquivo de chave na conta local. Quem controla essa conta pode ter acesso à assinatura. Em um computador compartilhado, mantenha a abertura automática desligada. Fechar a aba ou desconectar a sessão do navegador pode deixar o motor ativo. Para suspender assinaturas, confira as regras e o bloqueio do cofre em **Serviços**.

## Conexões e integrações

Abra [Configurações](http://127.0.0.1:3000/configuracoes) e procure **RPC, Jupiter e envio**. Para alterar credenciais pelo painel, use o cofre desbloqueado e confirme a senha quando solicitado. Quem opera apenas com extensão pode definir as variáveis locais antes de ligar o motor.

| Integração | Quando configurar |
| --- | --- |
| RPC Solana | O RPC público permite iniciar. Para uso frequente, defina um endpoint próprio da rede correta e acompanhe sua cota. |
| Jupiter | Configure sua chave para os recursos que exigem preços, cotações, swaps e acompanhamento de PnL. Algumas leituras dependem do modo de carteira e da sessão. |
| Solana Tracker | Métricas complementares do scanner, incluindo concentração e bundles quando disponíveis. |
| Telegram, Discord e webhook | Alertas opcionais. As opções de comando do Telegram exigem pareamento separado. |
| Claude Code | Opcional em **Desempenho**. A análise manual de reshapes usa o CLI instalado e autenticado na máquina. Ao solicitá-la, métricas de posições e redistribuições são enviadas ao serviço. |

### Variáveis opcionais

Se precisar, crie `.env.local` na raiz com **somente** as linhas que deseja configurar, uma por linha no formato `NOME=valor`. Os valores de conexão salvos no painel têm prioridade sobre os equivalentes de ambiente. Reinicie os dois processos após editar o arquivo.

| Variável | Finalidade |
| --- | --- |
| `BINPILOT_LANGUAGE` | Idioma do motor, `en` ou `pt-BR` |
| `SOLANA_RPC_URL` | URL do seu RPC Solana |
| `JUPITER_API_KEY` | Chave da Jupiter |
| `SOLANA_TRACKER_API_KEY` | Chave do Solana Tracker |
| `TERMINAL_DATA_DIR` | Pasta do SQLite, configurações, controle e logs. O padrão é `data/` na pasta do projeto |
| `TERMINAL_VAULT_PATH` | Caminho absoluto alternativo para o cofre criptografado |
| `BINPILOT_STATE_DIR` | Pasta separada da chave de abertura automática no Linux |
| `BINPILOT_ENGINE_PORT` | Porta local do motor, por padrão `3477` |
| `BINPILOT_V1_EXECUTION` | Experimental. Com `adaptive`, o cofre local agrupa etapas de abertura e depósito quando a simulação mostra taxa menor. O padrão é `off` |
| `BINPILOT_JITO_ADAPTIVE` | Experimental. Com `on`, reduz a gorjeta dinâmica da Jito em reshapes comuns depois de confirmações saudáveis. O padrão é `off` |
| `BINPILOT_RESHAPE_RETRY` | Experimental. Com `on`, refaz o reshape uma vez quando o preço andou antes da confirmação. Uma tentativa recusada pode custar taxa. O padrão é `off` |

Não coloque a chave privada da carteira nem a senha do cofre em `.env.local`. Se mudar uma pasta após o primeiro uso, os dados antigos continuam no local anterior. Use os mesmos caminhos absolutos no motor e no painel. O app não usa `DATABASE_URL`.

### Telegram

Em **Configurações → Notificações**, informe o token do seu próprio bot e o chat de destino. Para receber apenas alertas, mantenha os comandos desligados. Para controlar o terminal pelo Telegram, habilite **Aceitar comandos do meu número**, salve seu número com o código do país e envie `/start` ao bot em conversa privada. Siga a solicitação de contato e confirme o pareamento no painel. Para remover o acesso, use **Desparear** e desative os comandos.

Envie `/menu` para ver as posições abertas. Dali você pode:

- **Acompanhar uma posição.** Uma mensagem mostra o resultado em SOL e em dólar, a faixa, o preço de empate e as taxas a coletar.
- **Abrir uma posição.** Cole o endereço do token e escolha a pool, o formato, a faixa e o valor. A revisão vem com um desenho da faixa.
- **Agir sobre ela.** Zap Out, reshape, coleta de taxas, TP/SL e automações.
- **Receber avisos.** Um TP/SL concluído traz o resultado realizado, o card de PnL e o botão **Abrir de novo**, que prepara a mesma abertura para revisão. Também dá para marcar um lembrete em uma posição e ser avisado quando o SOL livre está acabando para as taxas da rede.

Tudo que movimenta fundos mostra uma revisão e espera o **Executar**, a menos que você ligue o **Modo rápido** nos ajustes do bot.

<!-- telegram-demo:start -->
<p align="center"><a href="https://github.com/lucasduarte/binpilot-public/releases/download/v1.3.0/binpilot-telegram-pt.mp4"><img src="docs/media/pt-telegram.webp" alt="Conversa do Telegram com o bot do BinPilot mostrando uma posição com resultado, faixa e botões" width="100%"></a><br><sub>Clique para baixar o vídeo do bot funcionando, 75 segundos, sem som. A conversa foi recriada com as mensagens do próprio bot e dados fictícios.</sub></p>
<!-- telegram-demo:end -->

O Telegram pode receber informações da sua carteira e das operações. Revise o destino de cada notificação. Não envie arquivos de carteira, senha, tokens de API ou conteúdo de logs em conversas ou tickets.

## Guia do painel

| Tela | Uso |
| --- | --- |
| [Painel](http://127.0.0.1:3000/) | Capital, faixa, bins, taxas, PnL e ações sobre cada posição. Cada card mostra o preço de empate, o resultado em cada preço e a liquidez da pool atrás dos seus bins, com a faixa em market cap, dólar ou SOL. Gere cards individuais ou consolidados e revise os valores antes de compartilhar. |
| [Scanner](http://127.0.0.1:3000/scanner) | Busque pools por token e filtre liquidez, volume, taxas/TVL, bin step, concentração e bundles. Compare de 2 a 4 pools lado a lado. As categorias consultam a Jupiter sob demanda e mantêm o catálogo em memória por uma hora. |
| [Desempenho](http://127.0.0.1:3000/desempenho) | Consulte o resultado realizado, o calendário e as posições encerradas. Abra uma para ver a faixa, a entrada, a saída e os rebalanceamentos sobre as velas. O painel geral também considera posições em aberto. |
| [Carteiras](http://127.0.0.1:3000/carteiras) e [Smart](http://127.0.0.1:3000/smart) | Acompanhe endereços públicos, posições e movimentos. Até 3 carteiras salvas também podem aparecer no Painel e no Telegram, sempre só para leitura. Copiar uma operação envolve uma nova posição e custos próprios. |
| [Alertas](http://127.0.0.1:3000/alertas) | Acompanhe avisos e condições monitoradas. |
| [Histórico](http://127.0.0.1:3000/historico) | Confira etapas, assinaturas, falhas e operações pendentes. |
| [Serviços](http://127.0.0.1:3000/servicos) | Confira o motor e o cofre. Pause, retome ou encerre regras de automação. |
| [Terminal](http://127.0.0.1:3000/terminal) | Investigue eventos e execução das operações. |
| [Simulador](http://127.0.0.1:3000/simulador) | Compare estratégias com dados disponíveis. Simulações não asseguram resultados futuros. |
| [Configurações](http://127.0.0.1:3000/configuracoes) | Ajuste conexões, taxas de prioridade, envio, scanner e integrações. |

## Da primeira posição à saída

1. **Escolha a pool.** Confira o endereço de contrato, a ordem dos ativos e a taxa de transferência do token. O mesmo ticker pode identificar ativos diferentes.
2. **Escolha a distribuição.** Spot, Curve, Bid-Ask e o preset misto distribuem a liquidez de formas diferentes. O bin step determina o intervalo de preços entre bins. Confira os limites efetivos depois do arredondamento.
3. **Defina a faixa e o capital.** Os botões 1h, 4h, 24h e 7d preenchem a faixa com o menor e o maior preço daquele período. **Só SOL, faixa dos dois lados** deposita SOL abaixo do preço e deixa vazios os bins de cima, para um reshape posterior espalhar os tokens comprados até o topo da faixa. Em uma faixa unilateral abaixo do preço, confira qual ativo será depositado. Uma posição fora da faixa pode ficar sem gerar taxas de negociação. Mantenha SOL disponível para taxas e contas. Se a faixa exigir criar novos conjuntos de bins, o bot pode pedir uma faixa menor.
4. **Veja o resultado possível.** Antes da revisão, **Resultado por preço** mostra quanto a posição valeria em cada preço do token, sem as taxas futuras. O pior caso é o resultado com o preço no piso da faixa.
5. **Confira antes de clicar.** Ações rápidas podem iniciar a execução imediatamente. Uma única operação pode gerar várias transações. Observe o progresso e confira as assinaturas no histórico.
6. **Gerencie a posição.** Use **Reshape** para redistribuir os ativos nos bins da mesma faixa. **Fast Reshape** aplica o preset salvo. Confira as consequências de usar blocos, pois cada trecho pode ser executado separadamente.
7. **Verifique o saldo final.** Fechar uma posição e converter o saldo em SOL são resultados distintos. O **Zap Out** tenta combinar retirada e venda quando possível. Se houver etapas separadas, confirme tanto o fechamento quanto a conversão. Consulte o histórico antes de repetir uma venda, inclusive em outro aplicativo.

Cada posição em SOL mostra o resultado em dólar e em SOL. Os dois podem ter sinais opostos, porque o resultado em dólar usa o preço do dia de cada aporte e retirada. Escolha **SOL** ou **USD** no card para definir como a posição conta no resumo.

O PnL depende da moeda selecionada, dos preços, dos aportes, das retiradas e da reconciliação de eventos. Uma leitura pendente não equivale a lucro zero. O painel usa os fechamentos disponíveis e pode exibir cobertura parcial. A página Desempenho tem seu próprio período de apuração.

## Automações

**O motor precisa continuar rodando e ter acesso à assinatura.** Sem computador ligado, internet, cota dos provedores ou cofre disponível, uma regra salva pode ficar sem executar. O preço pode passar pelo gatilho antes da próxima leitura. Após um reinício, confira o cofre e o estado de cada regra.

- **Take profit e stop loss** monitoram o PnL na moeda da regra. Verifique a unidade, o percentual e a ação de saída. Uma meta em SOL e outra em USD podem disparar em momentos diferentes. Você recebe um aviso quando a regra não consegue ler a posição. Uma saída recusada pela rede é refeita com dados novos e ainda assim pode falhar.
- **Acompanhar faixa** move uma posição elegível enquanto aguarda a entrada do preço. Confira a distância escolhida e os custos de cada movimento.
- **Auto Grid e Auto Grid dual** podem redistribuir ou reposicionar liquidez conforme as condições configuradas. Verifique limites, intervalos e comportamento de cada lado antes de ligar. **Espaço acima do preço** mantém bins vazios acima do preço atual a cada faixa refeita.
- **Coleta, reinvestimento e varredura** movimentam ativos. A varredura automática começa desligada e pode vender tokens elegíveis de toda a carteira, inclusive saldos que não vieram de uma posição. Confira a lista **Não vender**.
- **Pausar ou cancelar** pode impedir etapas futuras. Transações já transmitidas ainda podem confirmar. Em uma execução parcial, confira as etapas concluídas antes de retomar.

## Inicialização em segundo plano

A execução manual acima basta para começar. Para iniciar com o usuário do sistema, encerre os processos manuais, mantenha a pasta no lugar e use apenas uma das opções.

| Comando | Efeito |
| --- | --- |
| `npm run engine:install` | Instala a inicialização do motor |
| `npm run engine:install -- --with-ui` | Inclui o painel já compilado |
| `npm run engine:status` | Consulta o estado da instalação |
| `npm run engine:stop` | Solicita a parada do motor |
| `npm run engine:uninstall` | Remove o registro de inicialização |

No Windows, o instalador usa o Agendador de Tarefas no login do usuário. No Linux, usa serviços de usuário do systemd quando disponíveis. No WSL2, execute os comandos dentro da distribuição e mantenha as dependências instaladas nesse ambiente. A inicialização do motor e o desbloqueio do cofre são opções independentes.

## Dados e privacidade

| Local padrão | Conteúdo criado durante o uso |
| --- | --- |
| `data/terminal.db` | Banco SQLite com operações, estados e regras |
| `data/server-settings.json` | Configurações e credenciais das integrações. Trate o arquivo como confidencial |
| `data/engine.json` | Controle local do motor em execução. Não compartilhe |
| `data/logs/` | Diagnósticos que podem identificar carteiras e posições |
| `~/.binpilot-community/wallet-vault.json` | Cofre criptografado, se criado. No Windows, a pasta fica sob o perfil do usuário |
| `~/.local/state/binpilot-community/` | Estado de abertura automática no Linux quando habilitada, salvo configuração de XDG |
| Navegador | Preferências, filtros e sessão. A abertura manual pode manter um assinante temporário da nova posição na aba |

O projeto não envia seu histórico a um servidor central da comunidade. O motor consulta provedores externos para obter dados e enviar transações. Dependendo da função, esses serviços podem receber endereços públicos, consultas de mercado ou transações assinadas. Integrações opcionais recebem as informações necessárias ao serviço escolhido.

Faça backup protegido antes de atualizar. Para copiar o SQLite de forma consistente, interrompa o motor de forma controlada e copie a pasta de dados. Guarde o cofre e o material de recuperação separadamente. Não publique o diretório da instalação depois do uso. Para desinstalar, primeiro desative as regras que desejar interromper, remova a inicialização automática se instalada, pare os processos e preserve seus backups. Apagar o app não encerra posições na blockchain.

## Atualização

Escolha um momento sem operações pendentes. Verifique quais proteções ficarão sem monitoramento durante a manutenção. Encerre o painel e o motor antes de substituir arquivos. Para atualizar uma instalação feita com Git, use estes comandos na raiz do projeto.

```sh
git pull --ff-only
npm ci
npm run build
```

Reinicie os dois processos pelo método escolhido na instalação. Confira **Serviços** e **Histórico**. Se baixou um ZIP, extraia a nova versão separadamente e aponte para seus dados locais antes de iniciar.

## Solução de problemas

| Sintoma | O que conferir |
| --- | --- |
| Painel sem conexão ou HTTP 503 | Confira se `npm run engine` está ativo na mesma pasta e se os dois processos usam a mesma pasta de dados. |
| Porta 3000 ocupada | Inicie somente o painel com `npm start -- --port 3100` e abra [127.0.0.1:3100](http://127.0.0.1:3100). |
| Banco ou cofre aparentemente vazio | Confira o usuário do sistema, o diretório de trabalho e as variáveis de caminho antes de importar novamente. |
| Erro 429 | Reduza a frequência de consultas e confira a cota do RPC e da Jupiter. O scanner pode adiar leituras para priorizar vendas de proteção. |
| Preço ou PnL indisponível | Confira a chave Jupiter, a sessão e o histórico de aportes. Aguarde a atualização do indexador. |
| TP/SL sem execução | Confira motor, cofre, pausa global, regra ativa, moeda, PnL validado e avisos em Serviços. |
| Transação incerta | Consulte a assinatura no explorador e o histórico. Não repita a ação às cegas. |
| Falha ao carregar um módulo nativo | Confira a versão do Node e rode `npm ci` no sistema de destino. Não copie `node_modules` de outra máquina. |

Para diagnóstico local, use `npm run logs` ou `npm run logs:report -- --since 24h`. Remova dados identificáveis antes de compartilhar qualquer trecho. Para desenvolvimento, `npm run dev` substitui o painel de produção e `npm run typecheck` verifica o TypeScript. Mantenha o motor separado.

## Estrutura

- `src/app/` contém as rotas do painel e a ponte local para o motor.
- `src/components/` contém os componentes, assistentes e telas.
- `src/lib/` contém a integração com Solana e Meteora, o planejamento das transações, o cofre, o SQLite e os serviços.
- `scripts/` contém os pontos de entrada e os utilitários de execução.
- `public/` contém os ícones e as artes usadas nos cards de PnL.
- `vendor/` contém a dependência local de inteiros grandes.

## Licença e créditos

Este repositório está publicado para consulta e execução local pela comunidade. Esta versão não inclui uma licença geral. Os componentes de terceiros mantêm seus próprios termos, listados em [Avisos de terceiros](THIRD_PARTY_NOTICES.md).
