> **Status: template legado, corrigido para referência técnica.**
>
> A implementação atual da Eliane Fashion é mantida em `Pabloguilherme01/eliane-fashion-site`. Este repositório preserva uma arquitetura anterior baseada em Netlify/Firebase e permanece fora de produção.

# Eliane Fashion - Template Netlify

Template de referência para loja virtual com:
- Netlify Functions
- Firebase (Auth + Firestore)
- Mercado Pago
- Instagram Feed
- PWA
- Painel Admin

## Bloqueio de produção

Este repositório continua sendo um template legado. Os fluxos de pagamento ficam **fail-closed** por padrão:

- `LEGACY_PAYMENTS_HOMOLOGATION` precisa ser exatamente `sandbox`
- `MP_WEBHOOK_SECRET` é obrigatório
- `MP_ACCESS_TOKEN` precisa ser um token de teste (`TEST-...`)
- tokens `APP_USR-...` e qualquer configuração incompleta recusam criar preferência ou processar webhook

Não promover este template a produção, não conectar conta real de pagamento e não publicar ofertas a partir daqui.

## Homologação em sandbox

Quando houver intenção de reutilizar o desenho técnico, homologar somente com dados descartáveis:

1. Criar aplicação de **teste** no Mercado Pago e copiar o token `TEST-...`.
2. Configurar o webhook de teste para `/.netlify/functions/payment-webhook` e copiar a assinatura secreta.
3. Definir as variáveis abaixo em um ambiente isolado.
4. Exercitar reserva de estoque, aprovação, cancelamento, reembolso e reenvio da mesma notificação.
5. Confirmar que o estoque só permanece baixado depois da confirmação assinada e que cancelamento/reembolso devolvem a reserva.

Ainda falta, para qualquer reuso futuro: homologação ponta a ponta no sandbox oficial, URL HTTPS pública de teste e revisão operacional. A loja ativa continua em `eliane-fashion-site`.

## Variáveis de ambiente

| Variável | Descrição |
|---|---|
| `LEGACY_PAYMENTS_HOMOLOGATION` | Deve ser `sandbox` para liberar checkout e webhook neste template |
| `MP_ACCESS_TOKEN` | Token de **teste** do Mercado Pago (`TEST-...`) |
| `MP_WEBHOOK_SECRET` | Segredo de assinatura do webhook de teste |
| `FIREBASE_PROJECT_ID` | ID do projeto Firebase |
| `FIREBASE_CLIENT_EMAIL` | E-mail da conta de serviço |
| `FIREBASE_PRIVATE_KEY` | Chave privada do Firebase |
| `ADMIN_UID` | UID do usuário admin |
| `URL_BASE` | URL do ambiente de homologação |
| `INSTAGRAM_TOKEN` | Token do Instagram (opcional) |

## Fluxo de pagamento e estoque

- `functions/create-payment.js` lê nome, preço e estoque no Firestore, agrega itens repetidos e **reserva** o estoque em transação antes de criar a preferência.
- A reserva e a preferência expiram em 30 minutos, com 15 minutos extras para webhook atrasado. Antes de liberar, o sistema consulta pagamentos pelo `external_reference` e mantém o estoque se houver pagamento em andamento. `functions/release-expired-reservations.js` devolve o estoque de checkouts abandonados.
- `functions/payment-webhook.js` valida `x-signature` com o SDK oficial, consulta o pagamento no provedor e aplica o resultado de forma idempotente.
- Pagamento `approved` confirma o pedido já reservado.
- Pagamento `cancelled`, `rejected`, `refunded` ou `charged_back` devolve o estoque uma única vez, e somente quando o identificador do pagamento coincide com o pedido.
- `functions/update-stock.js` continua restrito a ajuste administrativo autenticado e **não** substitui a confirmação assinada do provedor.

## Estrutura normalizada

- `index.html` — página pública do exemplo.
- `admin/index.html` — painel administrativo de demonstração.
- `functions/` — Netlify Functions.
- `netlify.toml` — configuração de deploy.

O ZIP duplicado e nomes com extensões repetidas foram removidos. As funções de estoque exigem autenticação administrativa e o checkout deriva nome/preço/estoque do Firestore, em vez de confiar em valores enviados pelo navegador.

## Auditoria de dependências

`npm audit --omit=dev --audit-level=high` é o gate de produção. Depois da atualização via npm (`axios`, `firebase-admin`, `mercadopago` e o Firestore transitivo `9.4.1`), a auditoria de produção fica sem achados high/critical/moderate/low.

> Este continua sendo um template legado. O produto mantido é `Pabloguilherme01/eliane-fashion-site`.
