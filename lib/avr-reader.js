import path from "node:path";
import { unzipSync, strFromU8 } from "../third_party/avr-reader/fflate-0.8.2.mjs";
import sax from "../third_party/avr-reader/sax-1.4.4.cjs";

export const layouts = {
  low: {
    title: "6–20 кВ",
    columns: [
      "№ п/п",
      "Филиал",
      "РЭС",
      "Итого по Филиалу",
      "Дисп.наименование ВЛ",
      "Дисп.наименование участка",
      "Дата и время отключения",
      "Время включения планируемое",
      "Время включения факт",
      "Кол-во населения",
      "Кол-во ТП",
      "Населенные пункты кол-во",
      "СЗО",
      "СЗО Наименование",
      "Населенные пункты",
      "Мощность (МВт)",
      "Точки поставки",
      "ИТКЗ",
      "Статус",
      "РИСЭ Наименование",
      "РИСЭ Кол-во",
      "Кол-во бригад",
      "Кол-во человек",
      "Кол-во ед. техники",
      "Ход АВР (время, действие, кол-во персонала)",
    ],
    dates: [6, 7, 8],
    branch: 1,
    asset: 4,
    start: 6,
    end: 8,
    population: 9,
    tp: 10,
  },
  high: {
    title: "35–110 кВ",
    columns: [
      "Ключ источника",
      "ПЭС",
      "ЛЭП / Оборудование",
      "Протяженность поврежденного участка, линии, км",
      "Расчётное место",
      "Дата/Время отключения",
      "Дата/Время включения",
      "Кол-во населения",
      "Кол-во ТП",
      "Населенные пункты",
      "СЗО",
      "Мощность (кВт)",
      "Работа РЗиА.",
      "Реализованные мероприятия",
      "Последствия",
      "Состав бригады, старший",
      "Время начала производства работ/осмотр",
    ],
    dates: [5, 6, 16],
    branch: 1,
    asset: 2,
    start: 5,
    end: 6,
    population: 7,
    tp: 8,
  },
};
export const logColumns = ["Дата", "Пользователь", "Компьютер", "Файл", "Ячейка", "Было", "Стало"];
const norm = (v) =>
  String(v ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^а-яa-z0-9]/g, "");

function parseXml(bytes, open, close = () => {}, text = () => {}) {
  if (!bytes) throw new Error("В XLSX отсутствует обязательная часть книги");
  const parser = sax.parser(true, { strictEntities: true });
  parser.ondoctype = () => {
    throw new Error("Некорректный формат XML в книге");
  };
  parser.onopentag = (tag) => open(tag.name.split(":").pop(), tag.attributes);
  parser.onclosetag = (name) => close(name.split(":").pop());
  parser.ontext = parser.oncdata = text;
  parser.write(strFromU8(bytes)).close();
}

function stringTable(bytes) {
  const values = [];
  if (!bytes) return values;
  let value = "",
    capture = false,
    phonetic = false;
  parseXml(
    bytes,
    (tag) => {
      if (tag === "si") value = "";
      if (tag === "rPh") phonetic = true;
      if (tag === "t") capture = !phonetic;
    },
    (tag) => {
      if (tag === "si") values.push(value);
      if (tag === "rPh") phonetic = false;
      if (tag === "t") capture = false;
    },
    (chunk) => {
      if (capture) value += chunk;
    },
  );
  return values;
}

// Читаем только фактически заполненные ячейки. В шаблоне есть форматирование до XFC.
function sheetRows(bytes, strings, visit) {
  let row,
    rowNo,
    col,
    type,
    value,
    capture = false,
    inline = false;
  parseXml(
    bytes,
    (tag, a) => {
      if (tag === "row") {
        row = [];
        rowNo = Number(a.r);
      }
      if (tag === "c") {
        const letters = /^[A-Z]+/i.exec(a.r || "")?.[0] || "";
        col = 0;
        for (const c of letters.toUpperCase()) col = col * 26 + c.charCodeAt(0) - 64;
        type = a.t || "n";
        value = "";
        inline = false;
      }
      if (tag === "is") inline = true;
      if (tag === "v" || (inline && tag === "t")) capture = true;
    },
    (tag) => {
      if (tag === "v" || tag === "t") capture = false;
      if (tag === "is") inline = false;
      if (tag === "c" && value !== "" && row && col > 0) {
        const parsed =
          type === "s"
            ? strings[Number(value)]
            : type === "n" && Number.isFinite(Number(value))
              ? Number(value)
              : value;
        if (parsed != null && String(parsed).trim() !== "") row[col - 1] = parsed;
      }
      if (tag === "row") {
        if (row.length) visit(row, rowNo);
        row = null;
      }
    },
    (chunk) => {
      if (capture) value += chunk;
    },
  );
}

function excelDate(value, offset) {
  if (typeof value === "number") return value + offset;
  if (!value) return null;
  let m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ ,T]+(\d{1,2})[:.-](\d\d)(?::(\d\d))?)?$/.exec(
    String(value).trim(),
  );
  if (!m) {
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d\d)(?::(\d\d)(?:\.\d+)?)?Z?)?$/.exec(
      String(value).trim(),
    );
    if (!iso) return value;
    m = [null, iso[3], iso[2], iso[1], iso[4], iso[5], iso[6]];
  }
  return Date.UTC(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) / 86400000 + 25569;
}

function readTable(bytes, strings, schema, offset, isLog) {
  const output = [];
  const labels = isLog ? logColumns : schema.columns;
  let mapping, extras, headerRow;
  sheetRows(bytes, strings, (cells, rowNo) => {
    if (!mapping) {
      const normalized = cells.map(norm);
      if (!normalized.includes(norm(isLog ? "Ячейка" : labels[schema.start]))) return;
      mapping = labels.map((label) => normalized.indexOf(norm(label)));
      if (schema === layouts.high && mapping[0] < 0 && !cells[0]) mapping[0] = 0;
      if (!isLog && [schema.branch, schema.asset, schema.start, schema.end].some((i) => mapping[i] < 0))
        throw new Error("Изменились обязательные столбцы листа " + schema.title);
      extras = [];
      cells.forEach((v, i) => {
        if (!mapping.includes(i) && /[а-яa-z]/i.test(v)) extras.push([i, String(v).trim()]);
      });
      headerRow = rowNo;
      return;
    }
    const row = mapping.map((i) => cells[i] ?? null);
    if (isLog) {
      if (!row[0] || !row[4]) return;
      row[0] = excelDate(row[0], offset);
    } else {
      const branch = String(row[schema.branch] ?? "").trim();
      if (/^(?:итог(?:о)?(?:\s|$)|не трогать строку$)|\sитог(?:о)?$/i.test(branch)) return;
      if (!row[schema.asset] && !(schema === layouts.low && row[5])) return;
      for (const index of schema.dates) row[index] = excelDate(row[index], offset);
      row.push(
        extras
          .map(([i, name]) => (cells[i] == null ? "" : name + " · " + cells[i]))
          .filter(Boolean)
          .join("\n") || null,
      );
    }
    output.push(row);
  });
  if (!headerRow) throw new Error("Не найдена шапка листа " + (isLog ? "Лог" : schema.title));
  return output;
}

export function readAvrWorkbook(buffer) {
  let size = 0;
  const parts = unzipSync(buffer, {
    filter(entry) {
      if (
        !/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/i.test(
          entry.name,
        )
      )
        return false;
      size += entry.originalSize;
      if (size > 128 * 1024 * 1024) throw new Error("Распакованный XLSX превышает 128 МБ");
      return true;
    },
  });
  const sheets = [],
    links = new Map();
  let offset = 0;
  parseXml(parts["xl/workbook.xml"], (tag, a) => {
    if (tag === "workbookPr" && ["1", "true"].includes(a.date1904)) offset = 1462;
    if (tag === "sheet")
      sheets.push([norm(a.name), a["r:id"] || Object.entries(a).find(([key]) => key.endsWith(":id"))?.[1]]);
  });
  parseXml(parts["xl/_rels/workbook.xml.rels"], (tag, a) => {
    if (tag === "Relationship" && a.TargetMode !== "External")
      links.set(a.Id, path.posix.resolve("/xl", a.Target).slice(1));
  });
  if (!sheets.some(([title]) => /авр(?:620|35110)кв/.test(title))) return null;
  const result = {},
    strings = stringTable(parts["xl/sharedStrings.xml"]);
  for (const [title, id] of sheets) {
    const kind = title.includes("авр620кв")
      ? "low"
      : title.includes("авр35110кв")
        ? "high"
        : title === "лог"
          ? "log"
          : null;
    if (kind) result[kind] = readTable(parts[links.get(id)], strings, layouts[kind], offset, kind === "log");
  }
  if (!result.low && !result.high) return null;
  if (!result.low || !result.high) throw new Error("Для сравнения нужны оба листа сводки АВР");
  return { ...result, log: result.log || [] };
}
