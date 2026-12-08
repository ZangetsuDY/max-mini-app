import { fetchChatMessages, downloadAttachmentBytes } from "./max-attachment-source.js";
import { readAvrWorkbook } from "./avr-reader.js";
import { createAvrStats } from "./avr-statistics.js";
import { buildAvrWorkbook } from "./avr-workbook.js";

export function avrPeriod(from, to, now = Date.now(), fromTime = "00:00", toTime = "23:59") {
  const ms = (v) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return NaN;
    const value = Date.parse(v + "T00:00:00Z");
    return Number.isFinite(value) && new Date(value).toISOString().slice(0, 10) === v
      ? value - 10800000
      : NaN;
  };
  const minute = (time) =>
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ? (+time.slice(0, 2) * 60 + +time.slice(3)) * 60000 : NaN;
  const start = ms(from) + minute(fromTime),
    end = ms(to) + minute(toTime) + 60000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || start > now || ms(to) > now)
    return null;
  return { from, to, fromTime, toTime, start, until: Math.min(now, end - 1) };
}

const msec = (message) => {
  const value = Number(message.timestamp);
  return value > 0 && value < 1e12 ? value * 1000 : value;
};
function excelFiles(message) {
  const result = [];
  // Одна и та же коллекция может дублироваться на двух уровнях ответа MAX.
  const body = message.body?.attachments || [],
    outer = message.attachments || [];
  const key = (a) => JSON.stringify([a.payload?.url || a.url, a.filename || a.payload?.filename || a.name]);
  const seen = new Set(body.map(key));
  for (const a of [...body, ...outer.filter((a) => !seen.has(key(a)))]) {
    const url = a.payload?.url || a.url;
    const name = String(a.filename || a.payload?.filename || a.name || a.payload?.name || "").trim();
    const mime = String(a.mime_type || a.payload?.mime_type || a.content_type || "");
    if (
      /\.xlsx$/i.test(name) ||
      (!name && (/spreadsheetml\.sheet/i.test(mime) || /\.xlsx(?:[?#]|$)/i.test(url)))
    ) {
      result.push({ name: name || "Вложение.xlsx", attachment: a });
    }
  }
  return result;
}

async function retry(operation) {
  try {
    return await operation();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 450));
    return operation();
  }
}

export async function collectAvr(
  chatId,
  period,
  progress = () => {},
  { page = fetchChatMessages, download = downloadAttachmentBytes } = {},
) {
  const messages = new Map();
  let before = period.until;
  for (;;) {
    const batch = await retry(() => page(chatId, 100, before, period.start));
    if (!batch.length) break;
    let oldest = Infinity,
      added = 0;
    for (const message of batch) {
      const at = msec(message),
        mid = String(message.body?.mid ?? message.mid ?? message.body?.seq ?? "");
      if (!Number.isFinite(at) || !mid)
        throw new Error("MAX вернул сообщение без времени или идентификатора");
      oldest = Math.min(oldest, at);
      if (at < period.start || at > period.until || messages.has(mid)) continue;
      messages.set(mid, { at, mid, seq: String(message.body?.seq || ""), files: excelFiles(message) });
      added++;
    }
    progress({ stage: "Чтение сообщений", messages: messages.size });
    if (batch.length < 100 || oldest < period.start) break;
    if (oldest > before || (oldest === before && !added))
      throw new Error("MAX не выдал следующую страницу. Полноту периода подтвердить не удалось.");
    before = oldest;
  }
  const ordered = [...messages.values()].sort(
    (a, b) =>
      a.at - b.at || a.seq.localeCompare(b.seq, "en", { numeric: true }) || a.mid.localeCompare(b.mid),
  );
  const sources = [],
    stats = createAvrStats();
  const total = ordered.reduce((n, m) => n + m.files.length, 0);
  let done = 0;
  progress({ stage: "Обработка вложений", messages: ordered.length, total, done });
  for (const m of ordered) {
    if (!m.files.length) sources.push({ at: m.at, mid: m.mid, status: "Без вложения XLSX" });
    for (const f of m.files) {
      const source = { at: m.at, mid: m.mid, name: f.name };
      try {
        const bytes = await retry(() => download(f.attachment));
        const parsed = readAvrWorkbook(bytes);
        if (parsed) {
          const t = stats.consume(parsed, source);
          Object.assign(source, { no: t.no, low: t.low.records, high: t.high.records, status: "Учтён" });
        } else {
          if (/vyzhimka|выжимка/i.test(f.name)) throw new Error("Ожидаемые листы АВР не найдены");
          source.status = "Другая книга XLSX";
        }
      } catch (error) {
        throw new Error(f.name + " · сообщение " + m.mid + " · " + error.message);
      }
      sources.push(source);
      progress({ stage: "Обработка вложений", messages: ordered.length, total, done: ++done });
    }
  }
  if (!stats.trends.length)
    throw new Error(
      `За выбранные даты в чате не найдено отчётов АВР. Проверено сообщений: ${ordered.length}, вложений XLSX: ${total}.`,
    );
  progress({
    stage: "Формирование Excel",
    messages: ordered.length,
    total,
    done,
    reports: stats.trends.length,
  });
  return buildAvrWorkbook(stats, sources, period);
}
