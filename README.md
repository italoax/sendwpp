# SendWPP

Conecta o WhatsApp ao Gestor para enviar mensagens e gerenciar a conta pelo sistema.

Na hospedagem Hostinger, as sessões ficam em `.sendwpp/sessions/` na raiz do
site, fora de `hbuilds` e `public_html`. No primeiro início, a API recupera
as sessões vinculadas das versões anteriores, incluindo pareamentos por QR,
sem apagar os originais ou substituir sessões já persistidas. Um
`SESSIONS_DIR` absoluto fora de `hbuilds` continua sendo respeitado.

- Conexão por QR Code ou código de vinculação.
- Envio de textos, imagens, vídeos, áudios e documentos.
- Mensagem de cobrança com botão para copiar o código Pix pelo Baileys.
- Publicação e exclusão de status.
- Verificação de números que possuem WhatsApp.
- Acompanhamento da conexão e troca da conta vinculada.
- Rejeição automática de chamadas, quando ativada.

## Confirmação dos envios

Textos, mídias e áudios aguardam o ACK do WhatsApp antes de devolver
`confirmed: true` e HTTP 200. Um ID gerado localmente não confirma o envio.
Se o ACK não chegar em até 20 segundos após iniciar a tentativa, a API devolve
HTTP 202 com `pending: true` e `confirmed: false`. A mensagem pode ainda ser
enviada; esse resultado não deve provocar reenvio automático.

Essa confirmação é de transporte: não significa entrega no celular, leitura
ou pagamento confirmado. Atualize a API junto com o painel para habilitar a
verificação. Não é necessário alterar o banco de dados.

## Cobrança Pix

`POST /api/messages/send/pix`, com a autenticação habitual (`Authorization: Bearer TOKEN`):

```json
{
  "session": "default",
  "number": "5511999999999",
  "amount": "30.00",
  "body": "Sua mensalidade está disponível para pagamento.",
  "pix": {
    "key": "recebimentos@exemplo.com.br",
    "keyType": "Email",
    "merchantName": "Nome do titular"
  }
}
```

`amount` é o valor em reais, positivo, com até duas casas decimais. Os tipos
aceitos são CPF, CNPJ, Celular/PHONE, Email e Aleatória/EVP. A mensagem usa
`cta_copy` para mostrar o texto do modelo e o botão **Copiar código Pix**. O botão
copia um BR Code estático completo, com chave, titular, valor em reais e um txid
único de até 25 caracteres. O cliente cola o código em **Pix Copia e Cola** no
aplicativo do banco. Para exibir o valor na mensagem, use `{valor}` no Gestor.
Não envia resumo de pedido,
número de cobrança, quantidade, total no cabeçalho ou ação de atualizar status.
`referenceId` corresponde ao txid contido no código, sem cabeçalho visível.
O código segue o [Manual do Banco Central, seção 2.6](https://www.bcb.gov.br/content/estabilidadefinanceira/pix/Regulamento_Pix/II_ManualdePadroesparaIniciacaodoPix.pdf).
A cidade pode ser informada em `pix.merchantCity` ou `PIX_MERCHANT_CITY`. Sem
configuração, o campo informativo recebe `NAO INFORMADO`; não é atribuída uma
cidade fictícia ao titular. Nome e cidade são normalizados e limitados a 25 e
15 caracteres, respectivamente. Chaves maiores que 77 bytes são rejeitadas.
Chaves de celular brasileiras exigem DDD e nove dígitos, começando por 9.
O sistema não acrescenta um nono dígito ausente: copie a chave exata cadastrada
no banco para evitar apontar o pagamento a outro recebedor.
Não cria uma cobrança dinâmica no banco nem confirma recebimento:
`accepted: true` indica apenas confirmação de transporte
pelo servidor WhatsApp. Valide a exibição e a ação Pix no celular antes do uso;
a renderização depende da conta e do aplicativo. Não repita uma requisição que
terminou sem confirmação antes de conferir a conversa.

No Gestor, adicione `{cobranca_pix}` ao modelo sem anexo para usar a chave de
Minha Conta. Use `{valor}` no texto para apresentar o valor do cliente.
Para esta alteração, atualize e reinicie a `whatsapp-api`; o marcador e o
endpoint do Gestor continuam os mesmos. Apenas os novos envios usam o formato.
