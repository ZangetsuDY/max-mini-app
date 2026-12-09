import { createHash, randomUUID } from "node:crypto";
import { redisCommand, compareAndSet, runtimeStoreBackend } from "./runtime-store.js";
import { flushLocalKey } from "./local-store.js";
import { fetchChatMessages, downloadAttachmentBytes, decodeText } from "./max-attachment-source.js";
import { parseRequestCard, requestNumber, fileNumber, buildRequestWorkbook } from "./request-card.js";
import { validMailbox, smtpSettings, sendRequestMail } from "./request-mail.js";

const prefix = "lenenergo:max-mini-app:request-buffer:";
const configKey = prefix + "config", journal = prefix + "journal", queue = prefix + "queue";
const jobKey = id => prefix + "job:" + id;
const empty = { chatId: "", recipient: "", enabled: false, since: 0, cursor: 0, checkedAt: 0, scanError: "" };
const read = async key => JSON.parse(await redisCommand("GET", key));
const durable = async key => { if (runtimeStoreBackend() === "local") await flushLocalKey(key); };
const timestamp = m => Number(m.timestamp) < 1e12 ? Number(m.timestamp) * 1000 : Number(m.timestamp);
const midOf = m => String(m.body?.mid ?? m.mid ?? m.body?.seq ?? "");
const digest = value => createHash("sha256").update(value).digest("hex");

async function change(key, edit) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const raw = await redisCommand("GET", key);
    const next = edit(JSON.parse(raw));
    if (!next) return null;
    if (await compareAndSet(key, raw, JSON.stringify(next))) return next;
  }
  throw new Error("Хранилище занято. Повторите операцию.");
}

export async function saveBufferConfig(input, now = Date.now()) {
  const chatId = String(input.chatId ?? "").trim(), recipient = String(input.recipient ?? "").trim();
  const enabled = input.enabled === true;
  if ((enabled || chatId) && !/^-?[1-9]\d{0,18}$/.test(chatId)) throw new Error("Введите числовой ID чата MAX.");
  if ((enabled || recipient) && !validMailbox(recipient)) throw new Error("Введите один адрес электронной почты.");
  await change(configKey, previous => {
    const old = previous || empty;
    if (old.enabled === enabled && old.chatId === chatId && old.recipient === recipient) return old;
    return { ...empty, chatId, recipient, enabled, since: now, cursor: now, revision: randomUUID() };
  });
  await durable(configKey);
}

export async function bufferPanel(page = 0) {
  const [config, ids] = await Promise.all([read(configKey), redisCommand("ZRANGEBYSCORE", journal, "-inf", "+inf")]);
  const { chatId, recipient, enabled, checkedAt, scanError } = config || empty;
  const pages = Math.max(1, Math.ceil(ids.length / 25));
  page = Math.min(pages - 1, Math.max(0, Math.trunc(Number(page)) || 0));
  const keys = ids.reverse().slice(page * 25, page * 25 + 25).map(jobKey);
  const items = keys.length ? (await redisCommand("MGET", ...keys)).map(JSON.parse).filter(Boolean) : [];
  return {
    config: { chatId, recipient, enabled }, smtp: smtpSettings(), checkedAt, scanError, page, pages,
    items: items.map(({ id, number, recipient, at, status, updatedAt, error, attempts, nextAt }) =>
      ({ id, number, recipient, at, status, updatedAt, error, attempts, nextAt })),
  };
}

function candidates(message) {
  const text = String(message.body?.text || message.text || ""), heading = requestNumber(text);
  const files = new Map();
  for (const a of [...(message.body?.attachments || []), ...(message.attachments || [])]) {
    const name = String(a.filename || a.payload?.filename || a.name || a.payload?.name || "").trim();
    const number = fileNumber(name) || (/\.txt$/i.test(name) && heading);
    if (!number || files.has(name)) continue;
    files.set(name, { number, name, url: a.payload?.url || a.url || "" });
  }
  if (!files.size && heading && /^(?:Объект|Оборудование|Содержание работ):/im.test(text))
    return [{ number: heading, name: "", text }];
  return [...files.values()];
}

async function enqueue(config, message) {
  const mid = midOf(message), at = timestamp(message);
  for (const src of candidates(message)) {
    const id = digest(JSON.stringify([config.chatId, mid, src.name, src.number]));
    const key = jobKey(id);
    const entry = { id, mid, chatId: config.chatId, recipient: config.recipient, at, number: src.number,
      src, status: "queued", updatedAt: at, attempts: 0, nextAt: 0, error: "" };
    await redisCommand("SET", key, JSON.stringify(entry), "NX");
    await redisCommand("ZADD", journal, at, id);
    const job = await read(key);
    if (job?.status !== "sent") await redisCommand("ZADD", queue, at, id);
  }
}

async function scan(config, deps) {
  const until = deps.now(), start = Math.max(config.since, config.cursor - 120000);
  let before = until;
  const seen = new Set();
  for (;;) {
    const batch = await deps.page(config.chatId, 100, before, start);
    let oldest = Infinity;
    for (const m of batch) {
      const at = timestamp(m), mid = midOf(m);
      if (!Number.isFinite(at) || !mid) throw new Error("MAX вернул сообщение без времени или идентификатора.");
      oldest = Math.min(oldest, at);
      if (at < start || at > until || seen.has(mid)) continue;
      seen.add(mid);
      await enqueue(config, m);
    }
    if (batch.length < 100 || oldest < start) break;
    if (oldest >= before) throw new Error("MAX не выдал следующую страницу чата.");
    before = oldest;
  }
  await change(configKey, c => c?.revision === config.revision &&
    { ...c, cursor: Math.max(c.cursor, until), checkedAt: until, scanError: "" });
}

async function readCard(job, deps) {
  let text = job.src.text;
  if (!text) {
    let bytes;
    try {
      if (!job.src.url) throw new Error("Нет ссылки на TXT");
      bytes = await deps.download({ url: job.src.url });
    } catch {
      const messages = await deps.page(job.chatId, 100, job.at + 1, job.at - 1);
      const message = messages.find(m => midOf(m) === job.mid);
      const fresh = message && candidates(message).find(f => f.name === job.src.name);
      if (!fresh?.url) throw new Error("Вложение заявки недоступно в MAX.");
      bytes = await deps.download({ url: fresh.url });
    }
    text = decodeText(bytes);
  }
  return parseRequestCard(text, job.number);
}

const cooldown = tries => Math.min(60, 2 ** Math.min(tries - 1, 6)) * 60000;
async function processJob(job, config, deps) {
  const key = jobKey(job.id), now = deps.now();
  if (job.status === "sent") { await redisCommand("ZREM", queue, job.id); return; }
  if (job.status === "sending") {
    if (now - job.updatedAt > 5 * 60000)
      await change(key, j => j?.status === "sending" && j.updatedAt === job.updatedAt &&
        { ...j, status: "uncertain", error: "Подтверждение SMTP не получено. Проверьте ящик получателя перед повтором.", updatedAt: now });
    return;
  }
  if (!["queued", "waiting"].includes(job.status) || job.nextAt > now) return;
  // Download and persist the card even when the sender is not yet configured.
  if (!job.card) {
    try {
      const card = await readCard(job, deps);
      job = await change(key, j => j && !j.card && j.status === job.status && j.updatedAt === job.updatedAt &&
        { ...j, card, src: null, error: "", attempts: 0, status: "queued", updatedAt: deps.now() });
      if (!job) return;
    } catch (e) {
      await failure(job, e, deps, false);
      return;
    }
  }
  if (!deps.ready()) return;
  const current = await read(configKey);
  if (!current?.enabled || current.revision !== config.revision) return;
  let workbook;
  try { workbook = buildRequestWorkbook(job.card); }
  catch (error) { await failure(job, error, deps, false); return; }
  const claim = await change(key, j => j && ["queued", "waiting"].includes(j.status) && j.nextAt <= deps.now() &&
    { ...j, status: "sending", token: randomUUID(), attempts: j.attempts + 1, updatedAt: deps.now(), error: "" });
  if (!claim) return;
  await durable(key);
  try { await deps.send(claim, workbook); }
  catch (e) { await failure(claim, e, deps, true); return; }
  // An accepted email must never be resubmitted because of a subsequent storage error.
  await change(key, j => j?.token === claim.token &&
    { ...j, status: "sent", card: null, token: null, updatedAt: deps.now(), nextAt: 0, error: "" });
  await durable(key);
  await redisCommand("ZREM", queue, job.id);
}

async function failure(job, error, deps, mail) {
  const code = String(error.code || ""), response = Number(error.responseCode);
  const definite = !mail || response >= 400 || ["EAUTH", "EENVELOPE", "EDNS", "ETLS"].includes(code) ||
    ["CONNECTION_TIMEOUT", "GREETING_TIMEOUT"].includes(error.timeoutType) ||
    ["EHLO", "HELO", "STARTTLS", "MAIL FROM", "RCPT TO"].includes(error.command);
  const attempts = job.attempts + (mail ? 0 : 1);
  const status = !definite ? "uncertain" : (attempts >= 5 || response >= 500) ? "error" : "waiting";
  const detail = mail ? (response ? "SMTP " + response : code || "Нет подтверждения SMTP") :
    String(error.message || "Ошибка чтения заявки").replace(/https?:\/\/\S+/gi, "[ссылка]").slice(0, 200);
  const message = (mail ? "Отправка письма" : "Подготовка Excel") + ": " + detail +
    (status === "uncertain" ? ". Проверьте ящик получателя перед повтором." : "");
  await change(jobKey(job.id), j => j && j.status === job.status && j.updatedAt === job.updatedAt &&
    j.token === job.token && { ...j, status, attempts, token: null, updatedAt: deps.now(),
      error: message, nextAt: status === "waiting" ? deps.now() + cooldown(attempts) : 0 });
}

export async function retryRequest(id) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Некорректная запись.");
  const job = await change(jobKey(id), j => j && ["error", "uncertain", "waiting"].includes(j.status) &&
    { ...j, status: "queued", attempts: 0, error: "", nextAt: 0, updatedAt: Date.now() });
  if (!job) throw new Error("Состояние записи изменилось. Обновите журнал.");
  await redisCommand("ZADD", queue, job.at, job.id);
  await durable(jobKey(id));
}

export async function runRequestBuffer(overrides = {}) {
  const deps = { now: Date.now, page: fetchChatMessages, download: downloadAttachmentBytes,
    ready: () => smtpSettings().ready, send: sendRequestMail, ...overrides };
  const config = await read(configKey);
  if (!config?.enabled) return;
  try { await scan(config, deps); }
  catch (error) {
    await change(configKey, c => c?.revision === config.revision &&
      { ...c, checkedAt: deps.now(), scanError: error.message.replace(/https?:\/\/\S+/gi, "[ссылка]").slice(0, 220) });
  }
  const ids = await redisCommand("ZRANGEBYSCORE", queue, "-inf", "+inf");
  for (const id of ids) {
    const job = await read(jobKey(id));
    if (job) await processJob(job, config, deps);
  }
}

let running;
export function pollRequestBuffer() {
  if (!running) running = runRequestBuffer().finally(() => { running = null; });
  return running;
}
