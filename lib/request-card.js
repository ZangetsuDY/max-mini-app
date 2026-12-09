import { Sheet, createStyleSheet, packWorkbook, estimateLines, excelSerial } from "./outages-workbook.js";

const sections = [
  ["Объект и оборудование", ["Объект", "Оборудование", "Напряжение"]],
  ["Работы и сроки", ["Вид работ", "Начало работ, МСК", "Конец работ, МСК", "Аварийная готовность", "Содержание работ"]],
  ["Ответственные", ["Организация", "Подразделение", "Ответственный", "Исполнитель", "Контактный телефон"]],
  ["Согласование", ["Статус СК-11 (код)", "Правило", "Последняя нужная подпись (МСК)", "Примечание"]],
];
const fields = new Map(sections.flatMap(([, labels]) => labels.map(label => [label.toLowerCase(), label])));
const titlePattern = /^\s*Заявка\s+(?:СК|CK)[-–‑ ]?11\s*№\s*(\d{1,20})\s*$/im;
export const requestNumber = text => titlePattern.exec(String(text || ""))?.[1] || "";
export const fileNumber = name => /^(?:CK|СК)[- _]?11[_ -]+(\d{1,20})\.txt$/i.exec(name)?.[1] || "";

export function parseRequestCard(text, expected = "") {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
  const number = requestNumber(clean);
  if (!number || (expected && expected !== number)) throw new Error("Проверьте номер заявки в заголовке TXT и имени файла.");
  const values = {};
  let current = null;
  for (const line of clean.split("\n")) {
    const pair = /^\s*([^:\n]{1,70}):\s*(.*)$/.exec(line);
    if (pair) {
      const field = fields.get(pair[1].trim().toLowerCase());
      if (field || /^[\p{L}_][\p{L}\p{N} ()_,.\/-]*$/u.test(pair[1].trim()) || !current) {
        current = field || null;
        if (field) values[field] = [values[field], pair[2].trim()].filter(Boolean).join("\n");
        continue;
      }
    }
    if (current) values[current] += "\n" + line.trim();
  }
  for (const key of Object.keys(values)) values[key] = values[key].trim();
  if (!Object.values(values).some(Boolean)) throw new Error("В заявке не найдены заполненные поля.");
  return { number, values };
}

function dateValue(label, value) {
  if (!label.includes("МСК")) return null;
  const m = /^(\d{2})\.(\d{2})\.(\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return null;
  const ms = Date.parse(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6] || "00"}+03:00`);
  return Number.isFinite(ms) ? excelSerial(ms) : null;
}

// Excel limits a single row to 409 points. Continue long descriptions on subsequent rows.
function printableBlocks(text) {
  const blocks = [];
  let block = "";
  const append = line => {
    const next = block ? block + "\n" + line : line;
    if (block && estimateLines(next, 65) > 18) { blocks.push(block); block = line; }
    else block = next;
  };
  for (const line of text.split("\n")) {
    for (const part of line.match(/.{1,640}(?:\s+|$)|.{1,640}/gu) || [""]) append(part.trimEnd());
  }
  if (block) blocks.push(block);
  return blocks;
}

export function buildRequestWorkbook(card) {
  const styles = createStyleSheet({ archiveDates: true });
  const sheet = new Sheet("Заявка", styles);
  sheet.landscape = false;
  sheet.widths = [36, 76];
  sheet.cell(1, 0, "Заявка СК-11 № " + card.number, "title");
  sheet.cell(1, 1, "", "titleBand");
  sheet.merge(1, 0, 1, 1);
  sheet.height(1, 37);
  let row = 1;
  for (const [section, labels] of sections) {
    const present = labels.filter(label => card.values[label]);
    if (!present.length) continue;
    sheet.cell(++row, 0, section, "header");
    sheet.cell(row, 1, "", "header");
    sheet.merge(row, 0, row, 1);
    sheet.height(row, 24);
    for (const label of present) {
      const value = card.values[label], date = dateValue(label, value);
      for (const [i, block] of printableBlocks(value).entries()) {
        const alt = ++row % 2 ? "" : "Alt";
        sheet.cell(row, 0, i ? "" : label, "text" + alt);
        sheet.cell(row, 1, date ?? block, (date === null ? "text" : "archiveTime") + alt, date === null ? "text" : "number");
        sheet.height(row, Math.min(405, Math.max(26, estimateLines(block, 65) * 16 + 8)));
      }
    }
  }
  return packWorkbook([sheet], styles, { title: "Заявка № " + card.number, compress: true });
}
