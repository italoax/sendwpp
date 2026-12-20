import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { HttpError } from "./http-error.js";

const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 30_000;
// Limite do WhatsApp para vídeos; o gestor aceita o mesmo.
export const VIDEO_DOWNLOAD = { maxBytes: 64 * 1024 * 1024, timeoutMs: 120_000 };
const MAX_REDIRECTS = 5;

// Endereços que não são a internet pública: a própria máquina, a rede interna
// da hospedagem e o serviço de metadados da nuvem. Sem este bloqueio, quem tem
// o token poderia usar o download de mídia para ler serviços internos.
const privateNetworks = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
]) privateNetworks.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001:db8::", 32], ["3fff::", 20],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
  // Formatos que embutem um IPv4 (tradução, NAT64 e 6to4) e levariam à rede interna.
  ["::ffff:0:0:0", 96], ["64:ff9b::", 96], ["2002::", 16],
]) privateNetworks.addSubnet(address, prefix, "ipv6");

export function isPrivateAddress(address) {
  const family = isIP(address);
  if (family === 4) return privateNetworks.check(address, "ipv4");
  if (family !== 6) return true;
  // IPv4 escrito como IPv6 (::ffff:127.0.0.1) vale pelo endereço IPv4.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return privateNetworks.check(mapped[1], "ipv4");
  return privateNetworks.check(address, "ipv6");
}

async function assertPublicHost(url, resolve) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses;
  try {
    addresses = isIP(host) ? [{ address: host }] : await resolve(host, { all: true, verbatim: true });
  } catch {
    throw new HttpError(502, `Não foi possível encontrar o endereço da mídia: ${host}`);
  }
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new HttpError(400, "URL de mídia aponta para um endereço interno, que não é permitido.");
  }
}

export async function downloadBuffer(url, {
  maxBytes = MAX_MEDIA_BYTES,
  timeoutMs = MEDIA_TIMEOUT_MS,
  allowPrivateNetwork = process.env.MEDIA_ALLOW_PRIVATE_NETWORK === "1",
  resolve = lookup,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Limites de download inválidos.");
  }
  let source;
  try {
    source = new URL(url);
  } catch {
    throw new HttpError(400, "URL de mídia inválida. Use HTTP, HTTPS ou data URL.");
  }
  if (!["http:", "https:", "data:"].includes(source.protocol)) {
    throw new HttpError(400, "URL de mídia inválida. Use HTTP, HTTPS ou data URL.");
  }
  const tooLarge = () => new HttpError(413, `Mídia excede o limite de ${maxBytes} bytes.`);
  // Data URLs são decodificadas pelo fetch antes da leitura do corpo.
  if (source.protocol === "data:") {
    const separator = source.href.indexOf(",");
    const base64 = /;base64$/i.test(source.href.slice(0, separator));
    const encodedLimit = base64 ? Math.ceil(maxBytes / 3) * 4 : maxBytes * 3;
    if (source.href.length - separator - 1 > encodedLimit) throw tooLarge();
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new HttpError(502, "Tempo limite ao baixar mídia."));
  }, timeoutMs);
  timeout.unref?.();
  try {
    // Redirecionamentos são seguidos à mão para conferir cada destino: um site
    // público não pode redirecionar o download para um endereço interno.
    let response;
    for (let redirects = 0; ; redirects++) {
      if (source.protocol !== "data:" && !allowPrivateNetwork) await assertPublicHost(source, resolve);
      response = await fetch(source, { signal: controller.signal, redirect: "manual" });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status > 399 || !location) break;
      await response.body?.cancel();
      if (redirects >= MAX_REDIRECTS) throw new HttpError(502, "A mídia redirecionou vezes demais.");
      source = new URL(location, source);
      if (!["http:", "https:"].includes(source.protocol)) {
        throw new HttpError(400, "A mídia redirecionou para uma URL inválida.");
      }
    }
    if (!response.ok) throw new HttpError(502, `Falha ao baixar mídia: HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > maxBytes) throw tooLarge();

    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
    return {
      buffer: Buffer.concat(chunks, size),
      contentType: response.headers.get("content-type") || "",
    };
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `Falha ao baixar mídia: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
