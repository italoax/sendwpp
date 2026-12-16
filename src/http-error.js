// Erro com o código HTTP que a rota deve devolver. Só é usado em falhas que
// acontecem ANTES de a mensagem ir para o WhatsApp: o gestor trata esses códigos
// como "pode repetir sem duplicar". Falhas depois do envio continuam como 500.
export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
  }
}

export function httpStatusOf(error) {
  const code = Number(error?.statusCode);
  return Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500;
}
