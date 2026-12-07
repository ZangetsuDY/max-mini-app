import { Sheet, createStyleSheet, writeHeaderBlock, estimateLines, excelSerial, formatMsk, packWorkbook } from "./outages-workbook.js";
import { colName } from "./xlsx-export.js";

const DAY = 86_400_000;
const MOSCOW = 10_800_000;
const kinds = { emergency: "Аварийные", planned: "Плановые" };
const eventLabels = {
  baseline: "Активно на начало периода", appeared: "Появилось в сводке", returned: "Появилось повторно",
  changed: "Изменились данные", restored: "Включено"
};
const fields = [
  ["source", "РЭС / источник", 34], ["equipment", "Оборудование", 35], ["energyObject", "Энергообъект", 35],
  ["disconnectedObjects", "Обесточенные объекты", 45], ["appeals", "Обращений", 15],
  ["createdAt", "Создано по сводке", 22], ["createdBy", "Создал", 28], ["extraFields", "Дополнительные поля", 40]
];

function valuesOf(state) {
  const sources = state?.sources || [];
  return fields.map(([field]) => {
    if (field === "appeals" && sources.length === 1) return sources[0].appeals ?? "";
    const lines = sources.map((source) => {
      const raw = source[field];
      const text = field === "extraFields" ? (raw || []).map(([k, v]) => k + " · " + v).join("\n")
        : Array.isArray(raw) ? raw.join(", ") : String(raw ?? "");
      return sources.length > 1 && field !== "source" && text ? source.source + " · " + text : text;
    });
    return [...new Set(lines.filter(Boolean))].join("\n");
  });
}

function activity() {
  return { appeared: 0, returned: 0, changed: 0, restored: 0 };
}

// В последнем состоянии записи могут быть правки, сделанные уже после выбранных дат.
// Собираем реестр и остатки только из событий, известных к концу периода.
export function summarizeOutagePeriod({ items, reportCounts, period }) {
  const { first, last, start, end, now } = period;
  const records = [];
  const events = [];
  const days = new Map();
  const totals = {};
  for (const kind of Object.keys(kinds)) {
    totals[kind] = { ...activity(), unique: 0, carry: 0, reports: 0 };
    for (let d = first; d <= last; d++) {
      days.set(kind + d, { ...activity(), day: d, kind, reports: reportCounts[kind].get(d) || 0 });
    }
  }
  for (const { id, kind, events: history } of items) {
    const total = totals[kind];
    let state, active = false, firstSeen, lastRestored, changes = 0, appearances = 0;
    let cursor = 0;
    for (; cursor < history.length; cursor++) {
      const event = history[cursor];
      if (event.at >= start && !(event.at === start && event.type === "baseline")) break;
      active = event.type !== "restored";
      if (event.state) state = event.state;
    }
    const carry = active;
    if (carry) {
      total.carry++;
      events.push({ id, kind, at: start, type: "baseline", state });
    }
    let relevant = carry;
    for (; cursor < history.length; cursor++) {
      const event = history[cursor];
      if (event.at >= end || event.at > now) break;
      relevant = true;
      const bucket = days.get(kind + Math.floor((event.at + MOSCOW) / DAY));
      bucket[event.type]++;
      total[event.type]++;
      events.push({ id, kind, ...event, previous: event.type === "changed" ? state : null });
      if (event.state) state = event.state;
      active = event.type !== "restored";
      if (event.type === "restored") lastRestored = event.at;
      if (event.type === "changed") changes++;
      if (event.type === "appeared" || event.type === "returned") {
        firstSeen ??= event.at;
        appearances++;
      }
    }
    if (!relevant) continue;
    total.unique++;
    records.push({ id, kind, carry, active, firstSeen, lastRestored, changes, appearances, state });
  }
  for (const kind of Object.keys(kinds)) {
    const total = totals[kind];
    let active = total.carry;
    let observed = [...reportCounts[kind].keys()].some((d) => d < first);
    total.knownStart = observed;
    for (let day = first; day <= last; day++) {
      const row = days.get(kind + day);
      row.open = observed ? active : null;
      active += row.appeared + row.returned - row.restored;
      observed ||= row.reports > 0;
      row.close = observed ? active : null;
      total.reports += row.reports;
    }
    total.close = observed ? active : null;
  }
  records.sort((a, b) => a.id.localeCompare(b.id, "ru", { numeric: true }) || a.kind.localeCompare(b.kind));
  events.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id, "ru", { numeric: true }) || a.kind.localeCompare(b.kind));
  return { records, events, days: [...days.values()].sort((a, b) => a.day - b.day || a.kind.localeCompare(b.kind)), totals };
}

function table(styles, meta, name, subtitle, columns) {
  const sheet = new Sheet(name, styles);
  sheet.widths = columns.map((col) => col[1]);
  const last = columns.length - 1;
  let row = writeHeaderBlock(sheet, { title: name, subtitle, meta, warnings: [], lastCol: last });
  sheet.height(2, 32);
  columns.forEach(([label, , , header], i) => sheet.cell(row, i, label, header || "header"));
  sheet.height(row, 34);
  sheet.freezeRow = row;
  const head = row;
  return { sheet, append(values, forceStyles = []) {
    if (++row > 1048576) throw new Error("Превышено число строк одного листа Excel. Выберите более короткий период.");
    const alt = (row - head) % 2 === 0 ? "Alt" : "";
    let lines = 1;
    values.forEach((value, i) => {
      const [, width, style = "text"] = columns[i];
      const numeric = typeof value === "number";
      const chosen = forceStyles[i] || (style === "text" && numeric ? "num" : style) + alt;
      sheet.cell(row, i, value, chosen, numeric ? "number" : "text");
      if (!numeric) lines = Math.max(lines, estimateLines(value, width - 2));
    });
    sheet.height(row, Math.min(409, Math.max(22, lines * 14 + 6)));
  }, finish(filter = true) {
    if (filter) sheet.filter = "A" + head + ":" + colName(last) + row;
    return sheet;
  }};
}

function delta(event) {
  if (!event.state) return ["", ""];
  const before = valuesOf(event.previous);
  const after = valuesOf(event.state);
  const oldLines = [], newLines = [];
  fields.forEach(([, label], i) => {
    if (event.previous && before[i] === after[i]) return;
    if (event.previous) oldLines.push(label + " · " + (before[i] === "" ? "—" : before[i]));
    if (event.previous || after[i] !== "") newLines.push(label + " · " + (after[i] === "" ? "—" : after[i]));
  });
  return [oldLines.join("\n"), newLines.join("\n")];
}

export function buildOutageHistoryWorkbook(data) {
  const { from, to, now } = data.period;
  const { records, events, days, totals } = summarizeOutagePeriod(data);
  const generatedAt = new Date(now);
  const ru = (iso) => iso.split("-").reverse().join(".");
  const meta = ru(from) + " — " + ru(to) + " включительно · Москва · Сформировано " + formatMsk(generatedAt);
  const styles = createStyleSheet({ wrapHeader: true, archiveDates: true });
  const summary = table(styles, meta, "Сводка", "Показатели по полным сводкам MAX. Включение фиксируется, когда номер исчезает из сводки своего вида.", [
    ["Показатель", 55], ["Аварийные", 18, "num", "headEmergency"], ["Плановые", 18, "num", "headPlanned"], ["Всего", 18, "num", "headTotal"]
  ]);
  const metrics = [
    ["Отключений за период (уникальные номера по виду)", "unique"],
    ["Активны на начало периода", "carry"], ["Впервые появились в архиве", "appeared"],
    ["Появились повторно", "returned"], ["Включений по сводкам", "restored"], ["Изменений данных", "changed"],
    ["Активны на конец периода", "close"], ["Получено полных сводок", "reports"]
  ];
  for (const [label, key] of metrics) {
    const nums = Object.values(totals).map((t) => key === "carry" && !t.knownStart ? null : t[key]);
    summary.append([label, ...nums, nums.every(Number.isFinite) ? nums[0] + nums[1] : null],
      key === "unique" ? ["kpiLabel", "kpiEmergency", "kpiPlanned", "kpiTotal"] : []);
  }
  const noteRow = summary.sheet.freezeRow + metrics.length + 2;
  summary.sheet.cell(noteRow, 0, "Пустой остаток означает, что исходной сводки ещё не было. При пропуске сводок сохраняется последнее известное состояние.", "meta");
  summary.sheet.merge(noteRow, 0, noteRow, 3);
  summary.sheet.height(noteRow, 34);

  const daily = table(styles, meta, "По дням", "Каждая дата показана отдельно по двум видам. В колонке «Сводок» видны дни без наблюдений.", [
    ["Дата", 15, "day"], ["Вид", 16], ["Сводок", 12, "num"], ["Активны на начало", 16, "num"],
    ["Появилось", 14, "num"], ["Повторно", 13, "num"], ["Включено", 13, "num"], ["Изменений", 14, "num"], ["Активны на конец", 16, "num", "headTotal"]
  ]);
  for (const d of days) daily.append([25569 + d.day, kinds[d.kind], d.reports, d.open, d.appeared, d.returned, d.restored, d.changed, d.close]);

  const firstRow = daily.sheet.freezeRow + 1;
  for (const [col, color] of [["E", "EBA385"], ["G", "79C7B4"], ["I", "7CBCE0"]]) {
    daily.sheet.dataBars.push({ range: col + firstRow + ":" + col + (firstRow + days.length - 1), color });
  }

  const registry = table(styles, meta, "Отключения", "Одна строка на номер и вид. Поля взяты из последней сводки с этим номером к концу выбранного периода.", [
    ["№ отключения", 18, "id"], ["Вид", 16], ["Активно на начало", 18], ["На конец периода", 19],
    ["Первое появление в периоде", 24, "archiveTime"], ["Последнее включение в периоде", 24, "archiveTime"],
    ["Появлений в периоде", 15, "num"], ["Изменений", 14, "num"], ...fields.map(([, label, width]) => [label, width])
  ]);
  for (const r of records) registry.append([r.id, kinds[r.kind], r.carry ? "Да" : (totals[r.kind].knownStart ? "Нет" : "Нет данных"),
    r.active ? "Активно" : "Включено", r.firstSeen == null ? null : excelSerial(r.firstSeen),
    r.lastRestored == null ? null : excelSerial(r.lastRestored), r.appearances, r.changes, ...valuesOf(r.state)]);

  const timeline = table(styles, meta, "Хронология", "Время публикации сводки в MAX. Первая строка действующего отключения может показывать состояние на начало периода.", [
    ["Дата и время · МСК", 23, "archiveTime"], ["№ отключения", 18, "id"], ["Вид", 16], ["Событие", 28], ["Было", 58], ["Стало", 58]
  ]);
  for (const event of events) timeline.append([excelSerial(event.at), event.id, kinds[event.kind], eventLabels[event.type], ...delta(event)]);
  return packWorkbook([summary.finish(false), daily.finish(), registry.finish(), timeline.finish()], styles,
    { title: "Архив отключений", generatedAt, compress: true });
}
