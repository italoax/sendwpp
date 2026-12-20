import express from "express";
import { requireToken } from "./auth.js";
import { httpStatusOf } from "./http-error.js";

// Os clientes antigos mandam os campos com nomes diferentes (inglês, português,
// abreviações). Cada campo aceita a lista de nomes abaixo, na ordem.
const FIELDS = {
  session: ["session", "sessao", "sessionName"],
  number: ["number", "to", "telefone"],
  body: ["body", "text", "mensagem"],
  mediaUrl: ["mediaUrl", "url", "media"],
};

function field(body, names) {
  for (const name of names) {
    const value = body?.[name];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

// Responde com o código do erro: 4xx/503 quando a mensagem não chegou a sair,
// 500 para o resto. O gestor usa essa diferença para saber se pode repetir.
function route(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      res.status(httpStatusOf(error)).json({ ok: false, error: errorMessage(error) });
    }
  };
}

function badRequest(res, error) {
  res.status(400).json({ ok: false, error });
}

// 202: o WhatsApp não confirmou a tempo (pode ter saído); 422: recusado.
function sendResult(res, result) {
  res.status(result.pending ? 202 : result.ok ? 200 : 422).json(result);
}

export function createApp({ manager, apiToken }) {
  const app = express();
  app.locals.draining = false;
  // Não anuncia o framework nas respostas.
  app.disable("x-powered-by");
  // As respostas levam QR Code e código de pareamento: nada pode ficar em cache.
  app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  // Health check — minimalista, não revela nome de serviço. Scanner que bata
  // aqui sem token só vê "ok:true" e não consegue identificar o que está rodando.
  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  // Antes de ler o corpo: quem não tem o token não gasta memória do servidor.
  app.use(requireToken(apiToken));

  // 8mb cobre imagem/áudio/doc do WhatsApp (limites do próprio WA: imagem 16mb,
  // áudio 16mb, mas o caminho normal é < 8mb). Antes 20mb permitia DoS trivial.
  app.use(express.json({ limit: "8mb" }));
  app.use(express.urlencoded({ extended: true, limit: "8mb" }));
  // No Express 5, uma requisição sem corpo deixa req.body indefinido.
  app.use((req, _res, next) => {
    req.body ??= {};
    next();
  });

  // Durante o encerramento (deploy), recusa trabalho novo: nada é enviado, e o
  // gestor tenta de novo quando a nova versão subir.
  app.use((req, res, next) => {
    if (!req.app.locals.draining) return next();
    res.set("Connection", "close").status(503)
      .json({ ok: false, error: "Serviço do WhatsApp reiniciando. Tente novamente em instantes." });
  });

  const sessionState = (req, res) => res.json({ ok: true, ...manager.getState(req.params.session) });
  app.get("/session/status/:session", sessionState);
  app.get("/session/qr/:session", sessionState);

  app.post("/session/start/:session", route(async (req, res) => {
    res.json({ ok: true, ...await manager.start(req.params.session) });
  }));

  app.post("/session/restart/:session", route(async (req, res) => {
    res.json({ ok: true, ...await manager.restart(req.params.session) });
  }));

  // Desconecta o aparelho (logout) e libera a vinculação de outro número.
  app.post("/session/logout/:session", route(async (req, res) => {
    res.json({ ok: true, ...await manager.logout(req.params.session) });
  }));

  // Vincula por CÓDIGO de 8 dígitos (sem QR). Recebe o número de telefone.
  app.post("/session/pair/:session", route(async (req, res) => {
    const number = field(req.body, ["number", "phone", "telefone", "phoneNumber"]);
    if (!number) return badRequest(res, "Informe o número de telefone com DDD.");
    res.json({ ok: true, ...await manager.startPairing(req.params.session, number) });
  }));

  // Liga/desliga rejeição automática de chamadas para esta sessão.
  // Aceita { enabled: boolean } no corpo (também tolera "1"/"true").
  app.post("/session/calls-block/:session", route(async (req, res) => {
    const v = field(req.body, ["enabled", "value", "bloqueio"]);
    const enabled = v === true || v === 1 || v === "1" || v === "true" || v === "on";
    const result = manager.setRejectCalls(req.params.session, enabled);
    res.json({ ok: true, session: req.params.session, rejectCalls: result });
  }));

  // Checa em lote se cada número tem WhatsApp (no máximo 100 por chamada).
  app.post("/api/numbers/check", route(async (req, res) => {
    const numbers = [req.body?.numbers, req.body?.numeros].find(Array.isArray) ?? [];
    if (!numbers.length) return badRequest(res, "Informe a lista de numbers.");
    const results = await manager.checkNumbers(field(req.body, FIELDS.session), numbers);
    res.json({ ok: true, results });
  }));

  app.post("/api/messages/send", route(async (req, res) => {
    const number = field(req.body, FIELDS.number);
    const body = field(req.body, FIELDS.body);
    if (!number || !body) return badRequest(res, "number e body são obrigatórios.");
    sendResult(res, await manager.sendText(field(req.body, FIELDS.session), number, body));
  }));

  app.post("/api/messages/send/pix", route(async (req, res) => {
    const number = field(req.body, FIELDS.number);
    if (!number) return badRequest(res, "Informe number.");
    res.json(await manager.sendPixPayment(field(req.body, FIELDS.session), number, {
      amount: req.body.amount, body: req.body.body, pix: req.body.pix,
    }));
  }));

  // Teste do botão Pix: manda a mesma cobrança em cada formato de botão.
  app.post("/api/messages/send/pix-test", route(async (req, res) => {
    const number = field(req.body, FIELDS.number);
    if (!number) return badRequest(res, "Informe number.");
    res.json(await manager.sendPixFormatTest(field(req.body, FIELDS.session), number, {
      amount: req.body.amount, body: req.body.body, pix: req.body.pix,
    }));
  }));

  app.post("/api/messages/send/media", route(async (req, res) => {
    const number = field(req.body, FIELDS.number);
    const mediaUrl = field(req.body, FIELDS.mediaUrl);
    if (!number || !mediaUrl) return badRequest(res, "number e mediaUrl são obrigatórios.");
    sendResult(res, await manager.sendMedia(
      field(req.body, FIELDS.session), number, mediaUrl,
      field(req.body, ["caption", "body"]) || "",
      field(req.body, ["type", "kind"]) || "image",
      field(req.body, ["fileName", "filename"]) || "",
    ));
  }));

  app.post("/api/messages/send/audio-forward", route(async (req, res) => {
    const number = field(req.body, FIELDS.number);
    const mediaUrl = field(req.body, FIELDS.mediaUrl);
    if (!number || !mediaUrl) return badRequest(res, "number e mediaUrl são obrigatórios.");
    sendResult(res, await manager.sendMedia(field(req.body, FIELDS.session), number, mediaUrl, "", "audio"));
  }));

  // Publica um Status (story) — texto com cor de fundo, imagem ou vídeo.
  app.post("/api/status/send", route(async (req, res) => {
    const payload = {
      text: field(req.body, ["text", "body", "mensagem"]),
      backgroundColor: field(req.body, ["backgroundColor", "bg", "cor"]),
      font: req.body.font,
      mediaUrl: field(req.body, FIELDS.mediaUrl),
      caption: field(req.body, ["caption", "legenda"]) ?? "",
    };
    const recipients = Array.isArray(req.body.recipients) ? req.body.recipients : undefined;
    res.json(await manager.sendStatus(
      field(req.body, FIELDS.session), field(req.body, ["type", "tipo"]) || "text", payload, recipients,
    ));
  }));

  app.post("/api/status/delete", route(async (req, res) => {
    const { session, messageId, key, recipients, ownerJid } = req.body;
    if (!session || !messageId || !key || !Array.isArray(recipients) || !ownerJid)
      return badRequest(res, "Identificação do status é obrigatória.");
    res.json(await manager.deleteStatus(session, messageId, { key, recipients, ownerJid }));
  }));

  // Falhas fora das rotas (corpo inválido ou grande demais). Sem isto, o Express
  // devolve uma página com detalhes internos e grava o corpo recebido no log.
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    // Endereço malformado chega do Express só com "status", sem "statusCode".
    const status = httpStatusOf({ statusCode: error?.statusCode ?? error?.status });
    if (status >= 500) console.error("[whatsapp-api] Erro inesperado na requisição:", errorMessage(error));
    res.status(status).json({ ok: false, error: requestErrorMessage(status) });
  });

  return app;
}

function requestErrorMessage(status) {
  if (status === 413) return "O corpo da requisição passa do limite de 8 MB.";
  return status < 500 ? "Requisição inválida. Confira o formato dos dados enviados." : "Erro interno.";
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
