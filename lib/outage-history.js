import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { fetchChatMessages, messageId } from "./max-attachment-source.js";
import { compareAndSet, redisPipeline } from "./runtime-store.js";
import { outageChats, reportsInMessages, messageTime, PART_WINDOW } from "./outage-history-source.js";
import archiveSearch from "../shared/outage-search.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const PREFIX = "lenenergo:max-mini-app:outage-history";
const DAY = 86_400_000;
const MOSCOW = 3 * 3_600_000;
const DAYS = 45;
const kinds = ["emergency", "planned"];
const dayOf = (at) => Math.floor((at + MOSCOW) / DAY);
const startOfDay = (day) => day * DAY - MOSCOW;
const dayKey = (kind, day) => `${PREFIX}:${kind}:day:${day}`;

async function readKeys(keys) {
  const [values] = await redisPipeline([["MGET", ...keys]]);
  if (!Array.isArray(values)) throw new Error(values?.error || "Не удалось прочитать архив отключений");
  return values;
}

async function unpack(packed) {
  return packed ? JSON.parse((await decompress(Buffer.from(packed, "base64"))).toString()) : { states: [], frames: [] };
}

let revision = 0;
let cache = null;

// Каждый день независим. Внутри дня одинаковые состояния хранятся один раз.
// Сводка (включая пустую) и все её номера публикуются одной атомарной записью.
export async function saveOutageReports(kind, reports, now = Date.now()) {
  const days = new Map();
  for (const report of reports) {
    const day = dayOf(report.at);
    if (day > dayOf(now) || day < dayOf(now) - DAYS) continue;
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(report);
  }
  for (const [day, batch] of days) {
    const key = dayKey(kind, day);
    for (;;) {
      const [old] = await readKeys([key]);
      const book = await unpack(old);
      const known = new Set(book.frames.map((frame) => frame.id));
      const fresh = batch.filter((frame) => !known.has(frame.id));
      if (!fresh.length) break;
      const versions = new Map(book.states.map((state, index) => [JSON.stringify(state), index]));
      for (const report of fresh) {
        if (known.has(report.id)) continue;
        known.add(report.id);
        const refs = report.records.map((record) => {
          const content = JSON.stringify(record);
          if (!versions.has(content)) versions.set(content, book.states.push(record) - 1);
          return versions.get(content);
        });
        book.frames.push({ at: report.at, id: report.id, refs });
      }
      book.frames.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
      const packed = (await compress(JSON.stringify(book))).toString("base64");
      // Предыдущий день даёт исходное состояние для первой сводки окна.
      const ttl = Math.ceil((startOfDay(day + DAYS + 1) - now) / 1000);
      if (await compareAndSet(key, old, packed, ttl)) {
        revision++;
        cache = null;
        break;
      }
    }
  }
}

async function collectSource(kind, chatId, allowLegacyPlanned, fetchPage) {
  const cursorKey = `${PREFIX}:${kind}:cursor:${chatId}`;
  const [cursor] = await readKeys([cursorKey]);
  const floor = Math.max(startOfDay(dayOf(Date.now()) - DAYS), Number(cursor || 0) - PART_WINDOW);
  let before = null;
  let newest = 0;
  let overlap = [];
  for (;;) {
    const page = await fetchPage(chatId, 100, before);
    if (!page.length) break;
    const times = page.map(messageTime).filter(Boolean);
    if (!times.length) throw new Error("В сообщениях MAX нет времени публикации");
    const oldest = Math.min(...times);
    newest = Math.max(newest, ...times);
    if (before !== null && oldest > before) throw new Error("MAX не вернул предыдущую страницу чата");
    const messages = [...new Map([...page, ...overlap].map((m) => [messageId(m), m])).values()];
    const reports = reportsInMessages(messages, kind, allowLegacyPlanned).filter((r) => r.at >= floor);
    await saveOutageReports(kind, reports);
    if (page.length < 100 || oldest <= floor) break;
    // Начало составной сводки может оказаться на следующей (более старой) странице.
    overlap = messages.filter((m) => messageTime(m) <= oldest + PART_WINDOW);
    // Граница включительна: несколько частей могут прийти в одну миллисекунду.
    if (before === oldest) throw new Error("MAX не смог продолжить выдачу по времени сообщения");
    before = oldest;
  }
  if (newest && newest > Number(cursor || 0)) {
    const [saved] = await redisPipeline([["SET", cursorKey, String(newest), "EX", DAYS * 86400]]);
    if (saved !== "OK") throw new Error(saved?.error || "Не удалось сохранить позицию в чате");
  }
}

let collecting = null;
export function collectOutageHistory(fetchPage = fetchChatMessages) {
  if (!collecting) {
    const chats = outageChats();
    collecting = Promise.allSettled(kinds.filter((kind) => chats[kind]).map((kind) =>
      collectSource(kind, chats[kind], kind === "planned" && chats.planned !== chats.emergency, fetchPage)
    )).then((results) => {
      const errors = results.filter((r) => r.status === "rejected");
      if (errors.length) throw new AggregateError(errors.map((r) => r.reason), errors.map((r) => r.reason.message).join(", "));
    }).finally(() => { collecting = null; });
  }
  return collecting;
}

async function buildIndex(today) {
  const items = new Map();
  const lastReport = {};
  const reportCounts = { planned: new Map(), emergency: new Map() };
  const firstDay = today - DAYS + 1;
  for (const kind of kinds) {
    let previous = new Map();
    lastReport[kind] = null;
    // Читаем архив небольшими порциями, в том числе из внешнего Redis.
    for (let day = firstDay - 1; day <= today; day += 3) {
      const days = Array.from({ length: Math.min(3, today - day + 1) }, (_, n) => day + n);
      const values = await readKeys(days.map((date) => dayKey(kind, date)));
      for (const [n, packed] of values.entries()) {
        if (!packed) continue;
        const { frames, states } = await unpack(packed);
        const versions = states.map((state) => ({ state, signature: JSON.stringify(state) }));
        reportCounts[kind].set(days[n], frames.length);
        if (days[n] < firstDay) {
          previous = new Map(frames.at(-1).refs.map((ref) => [states[ref].id, versions[ref]]));
          for (const [id, value] of previous) {
            items.set(kind + ":" + id, {
              id, kind, events: [{ at: startOfDay(firstDay), type: "baseline", state: value.state }],
              active: true, state: value.state, changedAt: startOfDay(firstDay)
            });
          }
          continue;
        }
        for (const { at, refs } of frames) {
          lastReport[kind] = at;
          const current = new Map(refs.map((ref) => [states[ref].id, versions[ref]]));
          for (const [id, value] of current) {
            const key = kind + ":" + id;
            const prev = previous.get(id);
            if (prev?.signature === value.signature) continue;
            const item = items.get(key) || { id, kind, events: [] };
            const type = prev ? "changed" : item.events.length ? "returned" : "appeared";
            item.events.push({ at, type, state: value.state });
            Object.assign(item, { active: true, changedAt: at, state: value.state });
            items.set(key, item);
          }
          for (const id of previous.keys()) {
            if (current.has(id)) continue;
            const item = items.get(kind + ":" + id);
            item.events.push({ at, type: "restored" });
            item.changedAt = at;
            item.active = false;
          }
          previous = current;
        }
      }
    }
  }
  const sorted = [...items.values()].sort((a,b) => b.changedAt - a.changedAt || a.id.localeCompare(b.id, "ru", { numeric: true }) || a.kind.localeCompare(b.kind));
  return { items, sorted, lastReport, reportCounts };
}

function archiveIndex(now) {
  const today = dayOf(now);
  if (!cache || cache.day !== today || cache.revision !== revision || cache.until <= now) {
    const ticket = { day: today, revision, until: now + 30_000, index: buildIndex(today) };
    cache = ticket;
    ticket.index.catch(() => { if (cache === ticket) cache = null; });
  }
  return cache.index;
}

export function outageExportPeriod(from, to, now = Date.now()) {
  function parseDay(text) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return NaN;
    const ms = Date.parse(text + "T00:00:00Z");
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === text ? ms / DAY : NaN;
  }
  const first = parseDay(from);
  const last = parseDay(to);
  const today = dayOf(now);
  if (!Number.isInteger(first) || !Number.isInteger(last) || first > last ||
      first < today - DAYS + 1 || last > today) return null;
  return { from, to, first, last, start: startOfDay(first), end: startOfDay(last + 1), now };
}

export async function getOutagePeriodData(period) {
  const { sorted, reportCounts } = await archiveIndex(period.now);
  return { items: sorted, reportCounts, period };
}

export async function getOutageHistory(params, now = Date.now()) {
  const { items, sorted, lastReport } = await archiveIndex(now);
  const kind = params.get("kind") || "";
  const id = params.get("id");
  if (id !== null) return { item: items.get(kind + ":" + id) || null };
  const filtered = archiveSearch.filter(sorted, kind, params.get("q"));
  const size = 50;
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const page = Math.min(pages, Math.max(1, parseInt(params.get("page"), 10) || 1));
  return {
    items: filtered.slice((page - 1) * size, page * size).map(archiveSearch.listRow),
    lastReport, page, pages, total: filtered.length
  };
}
