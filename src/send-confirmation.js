import { generateMessageIDV2 } from '@whiskeysockets/baileys';

// O listener precisa existir antes do envio: o ACK pode chegar imediatamente.
// Este ACK confirma transporte, não entrega no aparelho nem leitura.
export async function sendWithConfirmation(socket, jid, payload, remember = () => {}) {
  if (typeof socket.waitForMessage !== 'function')
    throw new Error('Confirmação de envio indisponível nesta conexão do WhatsApp.');
  const messageId = generateMessageIDV2(socket.user?.id);
  const confirmation = socket.waitForMessage(messageId, 20_000)
    .then(node => ({ node }), error => ({ error }));
  const response = await socket.sendMessage(jid, payload, { messageId });
  remember(response);
  const { node, error } = await confirmation;
  if (error || !node || node.tag !== 'ack' || node.attrs?.class !== 'message' ||
      (node.attrs?.id && node.attrs.id !== messageId) || response?.key?.id !== messageId)
    return { ok: false, response, messageId, confirmed: false, pending: true, retrySafe: false };
  if (node.attrs?.error)
    return { ok: false, response, messageId, confirmed: false, pending: false,
      retrySafe: true, error: 'O WhatsApp recusou o envio da mensagem.' };
  return { ok: true, response, messageId, confirmed: true, pending: false };
}
