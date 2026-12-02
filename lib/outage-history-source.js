import { parseOutagesOmsMessage as parseEmergency } from "./outage-data.js";
import { parseOutagesOmsMessage as parsePlanned } from "./planned-outage-data.js";
import { messageId } from "./max-attachment-source.js";

export const PART_WINDOW = 12 * 60_000;
const HEADER = /СК-11\s+OMS\s*[•·]\s*(Аварийные|Плановые)\s+отключения/i;
const PART = /Часть\s*(\d+)\s*\/\s*(\d+)/gi;
const TOTAL = /^(?:(?:ИТОГО\s+)?(?:Аварийных|Плановых)(?:\s+с\s+объектами)?|ИТОГО)\s*:\s*(\d+)\s*$/gim;

export function outageChats() {
  return {
    emergency: String(process.env.OUTAGES_CHAT_ID || process.env.EMERGENCY_OUTAGES_CHAT_ID || "").trim(),
    planned: String(process.env.PLANNED_OUTAGES_CHAT_ID || process.env.PLANNED_CHAT_ID || "").trim()
  };
}

export function messageTime(message) {
  const value = Number(message?.timestamp);
  return value > 0 && Number.isFinite(value) ? (value < 1e12 ? value * 1000 : value) : 0;
}

// Номер может встречаться у нескольких РЭС. Сохраняем поля каждого источника.
function readReport(kind, text, meta) {
  const counts = [...text.matchAll(TOTAL)];
  const filtered = counts.filter((m) => /с\s+объектами/i.test(m[0]));
  const totals = (filtered.length ? filtered : counts).map((m) => Number(m[1]));
  if (!totals.length && /^Active\s+всего\s*:\s*0\s*$/im.test(text)) totals.push(0);
  const parse = kind === "planned" ? parsePlanned : parseEmergency;
  const snapshot = parse(text, { includeExtraFields: true });
  const rows = snapshot?.rowList || [];
  const byId = new Map();
  let count = 0;
  for (const row of rows) {
    if (row.count !== row.outages.length) return null;
    for (const { id, disconnectedObjects, extraFields = [], ...fields } of row.outages) {
      const variants = byId.get(id) || new Set();
      variants.add(JSON.stringify({
        source: row.label, ...fields,
        extraFields: extraFields.sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y)),
        disconnectedObjects: [...new Set(disconnectedObjects)].sort()
      }));
      byId.set(id, variants);
      count++;
    }
  }
  // Нулевой итог закрывает последний номер, даже если в сводке нет строк РЭС.
  // Проверяем также исходные заголовки номеров: парсер мог пропустить строку.
  const markers = [...text.matchAll(/^\s*Отключение\s*#.*$/gim)];
  if (markers.length !== count || (!totals.length && !count) ||
      totals.some((total) => total !== count && total !== byId.size)) return null;
  const records = [...byId].map(([id, variants]) => ({
    id, sources: [...variants].sort().map((entry) => JSON.parse(entry))
  }));
  return { ...meta, records };
}

// Обрабатываем все сводки в порядке отправки. Детали разных сводок не смешиваются.
export function reportsInMessages(messages, kind, allowLegacyPlanned = false) {
  const result = [];
  let pending = null;
  // MAX возвращает новые сообщения первыми; для совпавшего времени учитываем seq.
  const ordered = [...messages].reverse().sort((a, b) =>
    messageTime(a) - messageTime(b) || Number(a.body?.seq || 0) - Number(b.body?.seq || 0)
  );
  for (const message of ordered) {
    const at = messageTime(message);
    const text = String(message?.body?.text || "").replace(/\r|\*/g, "").trim();
    if (!at || !text) continue;
    const header = text.match(HEADER);
    const parts = [...text.matchAll(PART)].map((m) => [Number(m[1]), Number(m[2])]);
    const [part, total] = parts[0] || [1, 1];
    if (header) {
      const planned = /^п/i.test(header[1]);
      const legacy = allowLegacyPlanned && /(?:^|[•·])\s*(?:ИТОГО\s+)?плановых(?:\s+с\s+объектами)?\s*:/im.test(text);
      if ((kind === "emergency" && planned) || (kind === "planned" && !planned && !legacy)) {
        pending = null;
        continue;
      }
    }
    if (header && part === 1) {
      pending = { id: messageId(message), at, total, next: 1, texts: [] };
    } else if (!parts.length) {
      continue;
    }
    if (!pending) continue;
    if (total !== pending.total || total < 1 || total > 30 || at - pending.at > PART_WINDOW ||
        part !== pending.next || parts.some(([n,t], i) => n !== part + i || t !== total || n > total)) {
      pending = null;
      continue;
    }
    pending.texts.push(text);
    pending.next += parts.length || 1;
    if (pending.next > total) {
      const report = readReport(kind, pending.texts.join("\n"), { at: pending.at, id: pending.id });
      if (report) result.push(report);
      pending = null;
    }
  }
  return result;
}
