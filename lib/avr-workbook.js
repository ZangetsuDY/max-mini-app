import {
  Sheet,
  createStyleSheet,
  writeHeaderBlock,
  packWorkbook,
  excelSerial,
  estimateLines,
} from "./outages-workbook.js";
import { colName } from "./xlsx-export.js";
import { layouts, logColumns } from "./avr-reader.js";
import { avrChart } from "./avr-chart.js";

export function buildAvrWorkbook(stats, sources, period) {
  const styles = createStyleSheet({ wrapHeader: true, archiveDates: true });
  const sheets = [];
  const { trends, versions, changes, branches, logs } = stats;
  const messages = new Set(sources.map((s) => s.mid)).size;
  const meta = `${period.from.split("-").reverse().join(".")} ${period.fromTime} — ${period.to.split("-").reverse().join(".")} ${period.toTime} · МСК · Сообщений: ${messages} · Отчётов: ${trends.length}`;
  function table(name, subtitle, headers, widths, dateCols = [], numberFormat = true) {
    const sheet = new Sheet(name, styles);
    sheets.push(sheet);
    sheet.widths = widths;
    const head = writeHeaderBlock(sheet, {
      title: name,
      subtitle,
      meta,
      warnings: [],
      lastCol: headers.length - 1,
    });
    sheet.height(2, 33);
    headers.forEach((v, i) => sheet.cell(head, i, v, "header"));
    sheet.height(head, 44);
    sheet.freezeRow = head;
    let n = head;
    return {
      sheet,
      row(values, custom = []) {
        if (++n > 1048576)
          throw new Error("Превышено число строк листа Excel «" + name + "». Выберите меньший период.");
        const alt = (n - head) % 2 === 0 ? "Alt" : "";
        let lines = 1;
        values.forEach((v, i) => {
          const numeric = typeof v === "number" && Number.isFinite(v);
          const style =
            custom[i] ||
            (numeric && dateCols.includes(i)
              ? "archiveTime"
              : numeric && numberFormat && Number.isInteger(v)
                ? "num"
                : "text") + alt;
          sheet.cell(n, i, v, style, numeric ? "number" : "text");
          if (typeof v === "string") lines = Math.max(lines, estimateLines(v, widths[i] - 1));
        });
        sheet.height(n, Math.min(409, Math.max(21, lines * 14 + 6)));
      },
      finish() {
        sheet.filter = "A" + head + ":" + colName(headers.length - 1) + n;
      },
    };
  }
  const first = trends[0],
    last = trends.at(-1);
  const overview = table(
    "Обзор",
    "Показатели на первый и последний снимки. Численность населения и ТП взята из строк без указанного факта включения.",
    ["Показатель", "6–20 кВ", "35–110 кВ"],
    [58, 22, 22],
  );
  for (const [label, snap, key] of [
    ["Строк в первом отчёте", first, "records"],
    ["Строк в последнем отчёте", last, "records"],
    ["Без факта включения в первом отчёте", first, "open"],
    ["Без факта включения в последнем отчёте", last, "open"],
    ["Население по строкам без факта на конец", last, "people"],
    ["ТП по строкам без факта на конец", last, "tp"],
  ])
    overview.row(
      [label, snap.low[key], snap.high[key]],
      key === "open" && snap === last ? ["kpiLabel", "kpiEmergency", "kpiPlanned"] : [],
    );
  overview.sheet.cell(
    13,
    0,
    "Первый файл задаёт исходное состояние. Исчезновение строки отмечено отдельно от появления фактического времени включения.",
    "meta",
  );
  overview.sheet.merge(13, 0, 13, 2);
  overview.sheet.height(13, 34);
  overview.sheet.cell(
    14,
    0,
    "ID сравнения действует внутри этой книги. Для 35–110 кВ используется ключ источника, для 6–20 кВ — филиал, РЭС, время отключения, линия и участок. Неоднозначные правки показаны как выбытие и появление.",
    "meta",
  );
  overview.sheet.merge(14, 0, 14, 2);
  overview.sheet.height(14, 44);
  const dynamic = table(
    "Динамика",
    "Одна строка на каждое вложение АВР. Изменения считаются относительно предыдущего файла. У первого файла сравнение пустое.",
    [
      "№ отчёта",
      "Сообщение · МСК",
      "Строк 6–20 кВ",
      "Без факта 6–20 кВ",
      "Строк 35–110 кВ",
      "Без факта 35–110 кВ",
      "Появилось",
      "Исправлено записей",
      "Выбыло из файла",
      "Добавлен факт включения",
      "Файл",
      "С предыдущей публикации, мин",
    ],
    [13, 24, 17, 17, 17, 17, 14, 17, 17, 19, 45, 20],
    [1],
  );
  for (const t of trends)
    dynamic.row([
      t.no,
      excelSerial(t.at),
      t.low.records,
      t.low.open,
      t.high.records,
      t.high.open,
      ...["added", "changed", "missing", "restored"].map((k) => (t.no === 1 ? null : t[k])),
      t.file,
      t.no === 1 ? null : Math.round((t.at - trends[t.no - 2].at) / 6000) / 10,
    ]);
  for (const [col, color] of [
    ["D", "73BFC5"],
    ["F", "E8AB87"],
  ])
    dynamic.sheet.dataBars.push({ range: col + "6:" + col + (5 + trends.length), color });
  dynamic.finish();
  const byBranch = table(
    "По филиалам",
    "Сравнение первого и последнего файлов. Максимум рассчитан по всем почасовым снимкам периода.",
    [
      "Филиал / ПЭС",
      "Напряжение",
      "Строк в первом",
      "Строк в последнем",
      "Без факта в первом",
      "Без факта в последнем",
      "Разница без факта",
      "Максимум без факта",
      "Население без факта в последнем",
      "ТП без факта в последнем",
    ],
    [35, 18, 16, 16, 17, 19, 18, 18, 23, 19],
  );
  for (const b of [...branches.values()].sort(
    (a, b) => a.name.localeCompare(b.name, "ru") || a.kind.localeCompare(b.kind),
  )) {
    const end = b.lastNo === last.no ? b.last : { records: 0, open: 0, people: 0, tp: 0 };
    byBranch.row([
      b.name,
      layouts[b.kind].title,
      b.first.records,
      end.records,
      b.first.open,
      end.open,
      end.open - b.first.open,
      b.peak,
      end.people,
      end.tp,
    ]);
  }
  byBranch.finish();
  const diffs = table(
    "Изменения",
    "Сравнение соседних файлов. У правки перечислены изменённые поля, у появления и выбытия полная строка доступна по ID на листе напряжения.",
    [
      "№ отчёта",
      "Сообщение · МСК",
      "Напряжение",
      "ID сравнения",
      "Оборудование",
      "Событие",
      "Поле",
      "Было",
      "Стало",
    ],
    [12, 23, 16, 14, 38, 25, 36, 47, 47],
    [1],
  );
  for (const c of changes) {
    const layout = layouts[c.kind],
      isDate = layout.dates.includes(c.field);
    const dateStyle = (val) => (isDate && typeof val === "number" ? "archiveTime" : null);
    diffs.row(
      [
        c.no,
        excelSerial(trends[c.no - 1].at),
        layout.title,
        c.id,
        c.asset,
        c.event,
        c.field == null ? "" : layout.columns[c.field] || "Прочие поля",
        c.before,
        c.after,
      ],
      [null, null, null, null, null, null, null, dateStyle(c.before), dateStyle(c.after)],
    );
  }
  diffs.finish();
  for (const [kind, l] of Object.entries(layouts)) {
    const cols = ["ID сравнения", "С отчёта №", "По отчёт №", "Снимков", ...l.columns, "Прочие поля"];
    const widths = cols.map((c, i) =>
      i < 4
        ? 12
        : l.dates.includes(i - 4)
          ? 22
          : /ход авр|мероприятия|последствия|состав бригады|расчётное|прочие поля|наименование|населенные пункты$|работа рзиа|оборудование|ключ источника/i.test(
                c,
              )
            ? 39
            : Math.min(30, Math.max(16, c.length * 0.85)),
    );
    const detail = table(
      l.title,
      "Одинаковая версия хранится один раз за непрерывный диапазон отчётов. По номерам «С» и «По» можно восстановить любой снимок.",
      cols,
      widths,
      l.dates.map((n) => n + 4),
    );
    for (const v of versions[kind]) detail.row([v.id, v.from, v.to, v.to - v.from + 1, ...v.row]);
    detail.finish();
  }
  const journal = table(
    "Лог источника",
    "Журнал из исходных книг. Номера файлов показывают, в каких снимках встречалась эта строка журнала.",
    ["С отчёта №", "По отчёт №", ...logColumns],
    [14, 14, 23, 22, 23, 24, 16, 42, 42],
    [2],
  );
  for (const v of logs) journal.row([v.from, v.to, ...v.row]);
  journal.finish();
  const manifest = table(
    "Источники",
    "Все сообщения периода. Каждое XLSX-вложение учитывается отдельно. Номер отчёта связывает исходный файл с остальными листами.",
    [
      "№ отчёта",
      "Публикация · МСК",
      "ID сообщения MAX",
      "Имя файла",
      "Результат",
      "Строк 6–20 кВ",
      "Строк 35–110 кВ",
    ],
    [13, 23, 37, 48, 38, 18, 18],
    [1],
  );
  for (const s of sources) manifest.row([s.no, excelSerial(s.at), s.mid, s.name, s.status, s.low, s.high]);
  manifest.finish();
  return packWorkbook(sheets, styles, { title: "Отчеты АВР ЛЭ", compress: true, drawing: avrChart(trends) });
}
