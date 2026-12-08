import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layouts, readAvrWorkbook, logColumns } from "../lib/avr-reader.js";
import { createAvrStats } from "../lib/avr-statistics.js";
import { avrPeriod, collectAvr } from "../lib/avr-source.js";
import { Sheet, createStyleSheet, packWorkbook } from "../lib/outages-workbook.js";
import { unzipSync, strFromU8 } from "../third_party/avr-reader/fflate-0.8.2.mjs";
import { createSessionToken } from "../lib/security.js";
import { stopLocalStore } from "../lib/local-store.js";
import router from "../api/router.js";

const dir = await mkdtemp(join(tmpdir(), "avr-store-"));
process.env.DATA_DIR = dir;
process.env.STORAGE_BACKEND = "local";
process.env.AUTH_SECRET = "test-avr-secret";
process.env.APP_USERS_JSON = JSON.stringify([
  { username: "dev", isDeveloper: true, fullName: "Тест", salt: "t", passwordHash: "t" },
  { username: "reader", isDeveloper: false, fullName: "Тест", salt: "t", passwordHash: "t" },
]);
after(async () => {
  await stopLocalStore();
  await rm(dir, { recursive: true, force: true });
});

function inputWorkbook(edited = false) {
  const styles = createStyleSheet(),
    sheets = [];
  const low = [
    null,
    "ФЛ",
    "РЭС",
    null,
    edited ? "Линия исправлена" : "Линия",
    "Участок",
    46360.5,
    null,
    edited ? 46361 : null,
    45,
    2,
  ];
  const high = ["источник-001", "ФЛ", "Оборудование", null, null, 46360, null, 0, 0];
  for (const [title, headers, rows] of [
    ["Сводка АВР 6-20кВ", layouts.low.columns, [low, low, [null, "ФЛ ИТОГО", null, 55]]],
    ["Сводка АВР 35-110кВ", layouts.high.columns, [[null, "НЕ ТРОГАТЬ СТРОКУ", "НЕ ТРОГАТЬ СТРОКУ"], high]],
    ["Лог", logColumns, [[46360.5, "Тест", "Пост", "Ввод", "A2", "а", "б"]]],
  ]) {
    const sheet = new Sheet(title, styles);
    sheets.push(sheet);
    [headers, ...rows].forEach((row, r) =>
      row.forEach((v, c) => sheet.cell(r + 1, c, v, "text", typeof v === "number" ? "number" : "text")),
    );
  }
  return packWorkbook(sheets, styles, { title: "Выжимка", compress: true });
}
const until = Date.parse("2026-12-08T22:00:00+03:00");
const period = avrPeriod("2026-12-08", "2026-12-08", until);
const at = period.start + 4 * 3600000;
const file = (name) => ({
  type: "file",
  filename: name,
  payload: { url: "https://files.max.ru/example/" + name },
});
test("Период АВР, московская полночь, минуты и ошибочные даты", () => {
  assert.equal(period.start, Date.parse("2026-12-07T21:00:00Z"));
  const minute = avrPeriod(period.from, period.to, until, "04:18", "04:18");
  assert.equal(minute.until - minute.start, 59999);
  for (const args of [
    ["2026-11-31", period.to],
    ["2026-12-09", "2026-12-09"],
    [period.from, period.to, until, "23:00", "03:00"],
  ])
    assert.equal(avrPeriod(...(args.length === 2 ? [...args, until] : args)), null);
});
test("Строки, повторы и журнал: итог шаблона не входит в статистику, одинаковые строки сохраняют кратность", () => {
  const parsed = readAvrWorkbook(inputWorkbook());
  assert.deepEqual([parsed.low.length, parsed.high.length, parsed.log.length], [2, 1, 1]);
  const s = createAvrStats();
  s.consume(parsed, { name: "1", at });
  s.consume(parsed, { name: "2", at: at + 10 });
  assert.equal(s.versions.low.length, 2);
  assert.equal(s.versions.low[0].to, 2);
  assert.equal(s.logs.length, 1);
  assert.equal(s.trends[1].changed, 0);
  const updated = readAvrWorkbook(inputWorkbook(true));
  const unique = createAvrStats();
  unique.consume({ ...parsed, low: parsed.low.slice(0, 1) }, { name: "1", at });
  const t = unique.consume({ ...updated, low: updated.low.slice(0, 1) }, { name: "2", at: at + 1000 });
  assert.deepEqual([t.added, t.changed, t.missing, t.restored], [0, 1, 0, 1]);
  assert.equal(unique.changes.length, 2);
});
test("Все страницы MAX, перекрывающиеся границы, несколько вложений и журнал каждого сообщения", async () => {
  const attachments = [file("1.xlsx"), file("2.xlsx")],
    bytes = inputWorkbook();
  const messages = Array.from({ length: 155 }, (_, i) => ({
    timestamp: at + i,
    body: { mid: "m" + i, attachments: i === 0 ? attachments : i === 154 ? [file("3.xlsx")] : [] },
  }));
  messages[0].attachments = attachments;
  const calls = [],
    downloads = [];
  const out = await collectAvr("test", period, () => {}, {
    page: async (_id, n, from, to) => {
      calls.push(from);
      return messages
        .filter((m) => m.timestamp >= to && m.timestamp <= from)
        .reverse()
        .slice(0, n);
    },
    download: async (a) => {
      downloads.push(a.filename);
      return bytes;
    },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(downloads, ["1.xlsx", "2.xlsx", "3.xlsx"]);
  const entries = unzipSync(out);
  const manifest = strFromU8(entries["xl/worksheets/sheet8.xml"]);
  assert.match(manifest, /Сообщений: 155 · Отчётов: 3/);
  assert.equal([...manifest.matchAll(/Без вложения XLSX/g)].length, 153);
  assert.ok(entries["xl/charts/chart1.xml"]);
  assert.match(strFromU8(entries["xl/worksheets/sheet2.xml"]), /1\.xlsx/);
  await assert.rejects(
    collectAvr("test", period, () => {}, {
      page: async () => messages.slice(0, 1),
      download: async () => Buffer.from("bad"),
    }),
    /1.xlsx/,
  );
});
test("ID чата сохраняется строкой и доступен для изменения только разработчику", async () => {
  const route = (path, user, method = "GET", body) =>
    router.fetch(
      new Request("http://local/api/" + path, {
        method,
        headers: user
          ? {
              "X-App-Session": createSessionToken({ username: user, fullName: "Тест" }),
              "Content-Type": "application/json",
            }
          : {},
        body: body && JSON.stringify(body),
      }),
    );
  const config = "admin/excel-export-config?type=avr",
    report = "excel-exports?type=avr";
  assert.equal((await route(report, null, "POST")).status, 401);
  assert.equal((await route(config, "reader", "POST", { chatId: "-123" })).status, 403);
  assert.equal((await route(config, "dev", "POST", { chatId: "letter" })).status, 400);
  const id = "-9007199254740993";
  assert.equal((await (await route(config, "dev", "POST", { chatId: id })).json()).chatId, id);
  assert.equal((await (await route(config, "dev")).json()).chatId, id);
  assert.equal((await route(report + "&from=bad&to=bad", "dev", "POST")).status, 400);
  assert.equal((await route(report + "&job=other", "dev")).status, 404);
  assert.equal((await route(config, "dev", "POST", { chatId: "" })).status, 200);
  assert.equal((await route(report, "dev", "POST")).status, 409);
});
