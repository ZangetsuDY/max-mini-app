import { createHmac } from "node:crypto";
import { setSystemState } from "../lib/runtime-store.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectOutageHistory, getOutageHistory, saveOutageReports } from "../lib/outage-history.js";
import { reportsInMessages } from "../lib/outage-history-source.js";
import { createSessionToken } from "../lib/security.js";
import { stopLocalStore } from "../lib/local-store.js";
import router from "../api/router.js";

const dir = await mkdtemp(join(tmpdir(), "outage-history-"));
process.env.DATA_DIR = dir;
process.env.STORAGE_BACKEND = "local";
process.env.AUTH_SECRET = "local-test-secret";
process.env.APP_USERS_JSON = JSON.stringify([
  { username: "developer", fullName: "Тест", isDeveloper: true, salt: "test", passwordHash: "test" },
  { username: "reader", fullName: "Тест", salt: "test", passwordHash: "test" }
]);
after(async () => { await stopLocalStore(); await rm(dir, { recursive: true, force: true }); });

const now = Date.now();
const t = now - 60 * 60_000;
const day = 86_400_000;
const header = "СК-11 OMS • Аварийные отключения";
const planned = "СК-11 OMS • Плановые отключения";
const msg = (i, text, at = t + i * 1000) => ({ timestamp: at, body: { mid: "m" + i, text } });
function report(id, appeals = 0, label = "Тестовый РЭС") {
  return `${header}\nАварийных: 1\n${label} • аварийных: 1\nОтключение #${id}\nСоздано: 02.12.2026 07:00\nОборудование: ТП\nОбесточенные объекты: КЛ-2, КЛ-1\nОбращений: ${appeals}\nИТОГО: 1`;
}
const zero = header + "\nАварийных: 0\nИТОГО: 0";
const query = (params, at = now) => getOutageHistory(new URLSearchParams(params), at);
const request = (params, user) => router.fetch(new Request("http://local/api/admin/outage-history?" + new URLSearchParams(params), {
  headers: user ? { "X-App-Session": createSessionToken({ username: user, fullName: "Тест", isDeveloper: user === "developer" }) } : {}
}));

test("Части, нулевой итог, защита от чужой или неполной сводки", () => {
  const part1 = msg(1, header + "\nЧасть 1/2\nАварийных: 1\nРЭС · аварийных: 1");
  const part2 = msg(2, "Часть 2/2\nОтключение #018\nОбращений: 1\nИТОГО: 1");
  assert.deepEqual(reportsInMessages([part2, part1], "emergency")[0].records.map((r) => r.id), ["018"]);
  assert.deepEqual(reportsInMessages([part1], "emergency"), []);
  assert.deepEqual(reportsInMessages([part1, msg(9, planned + "\nПлановых: 0", part1.timestamp + 500), part2], "emergency"), []);
  assert.deepEqual(reportsInMessages([msg(1, report(1).replace("аварийных: 1", "аварийных: 2"))], "emergency"), []);
  assert.deepEqual(reportsInMessages([msg(1, header), msg(2, header + "\nАварийных: 3")], "emergency"), []);
  assert.deepEqual(reportsInMessages([msg(1, zero)], "planned", true), []);
  assert.deepEqual(reportsInMessages([msg(1, zero)], "emergency")[0].records, []);
  assert.equal(reportsInMessages([msg(1, planned + "\nПлановых: 0")], "planned").length, 1);
});

test("Догрузка страниц, повторы, смена РЭС, включение и повторное появление", async () => {
  process.env.OUTAGES_CHAT_ID = process.env.PLANNED_OUTAGES_CHAT_ID = "test-chat";
  const messages = [msg(1, report("018")), msg(2, report("018")), msg(3, report("018", 2, "Другой РЭС")),
    msg(4, header + "\nЧасть 1/2\nАварийных: 0"), msg(5, zero),
    msg(6, report("018", 1)), msg(7, report("018").replace(header, planned).replaceAll(/аварийных/gi, "плановых"))];
  for (let i = 8; i <= 105; i++) messages.push(msg(i, "Обсуждение"));
  const pages = [];
  const fetchPage = async (_chat, count, before) => {
    pages.push(before);
    return messages.filter((m) => !before || m.timestamp <= before).reverse().slice(0, count);
  };
  await collectOutageHistory(fetchPage);
  await collectOutageHistory(fetchPage);
  assert.ok(pages.some((at) => at !== null));
  const result = await query({ kind: "emergency", id: "018" });
  assert.equal(result.item.active, true);
  assert.deepEqual(result.item.events.map((e) => [e.type, e.at]), [
    ["appeared", t + 1000], ["changed", t + 3000], ["restored", t + 5000], ["returned", t + 6000]
  ]);
  assert.equal(result.item.events[1].state.sources[0].appeals, 2);
  assert.equal(result.item.events[1].state.sources[0].source, "Другой РЭС");
  assert.equal((await query({ kind: "planned", id: "018" })).item.events.length, 1);
  assert.equal((await query({ q: "№ 01" })).total, 2);
  const apiError = async () => { throw new Error("MAX недоступен"); };
  await assert.rejects(collectOutageHistory(apiError), /MAX недоступен/);
  assert.equal((await query({ kind: "emergency", id: "018" })).item.active, true);
});

test("Параллельное поступление сводок, восстановление порядка и поиск по всем страницам", async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ id: String(8000+i), sources: [{ source: "РЭС" }] }));
  await Promise.all([
    saveOutageReports("emergency", [{ at: t + 200_000, id: "many", records: many }]),
    saveOutageReports("emergency", [{ at: t + 201_000, id: "clear", records: [] }])
  ]);
  const page = await query({ kind: "emergency", q: "80", page: "2" });
  assert.equal(page.total, 60);
  assert.equal(page.items.length, 10);
  assert.ok(page.items.every((i) => !i.active));
  const single = (await query({ kind: "emergency", id: "8059" })).item;
  assert.deepEqual(single.events.map((e) => e.type), ["appeared", "restored"]);
});

test("За границей 45 дней скрыты завершённые отключения; на границе виден переход", async () => {
  const oldest = (Math.floor((now + 10_800_000)/day) - 44)*day - 10_800_000;
  const row = (id) => [{ id, sources: [{ source: "РЭС" }] }];
  await saveOutageReports("planned", [
    { id: "expired", at: oldest - 5000, records: row("expired") },
    { id: "carry", at: oldest - 1000, records: row("811") },
    { id: "boundary", at: oldest + 1000, records: [] }
  ]);
  assert.equal((await query({ kind: "planned", id: "expired" })).item, null);
  const item = (await query({ kind: "planned", id: "811" })).item;
  assert.deepEqual(item.events.map((e) => e.type), ["baseline", "restored"]);
});

test("Составная сводка на границе страниц и дополнительные поля отключения", async () => {
  process.env.OUTAGES_CHAT_ID = "test-multipart";
  process.env.PLANNED_OUTAGES_CHAT_ID = "";
  const first = msg(501, header + "\nЧасть 1/2\nАварийных: 1\nРЭС · аварийных: 1");
  const second = msg(502, "Часть 2/2\nОтключение #777\nПримечание: текст <из сводки>\nИТОГО: 1");
  const messages = [first, second];
  for (let i = 503; i < 602; i++) messages.push(msg(i, "Обсуждение"));
  await collectOutageHistory(async (_chat, limit, before) =>
    messages.filter((m) => !before || m.timestamp <= before).reverse().slice(0, limit)
  );
  const { item } = await query({ kind: "emergency", id: "777" });
  assert.equal(item.events.length, 1);
  assert.deepEqual(item.state.sources[0].extraFields, [["Примечание", "текст <из сводки>"]]);
});

test("Поиск по любому оборудованию или энергообъекту из истории отключения", async () => {
  const first = { id: "91235", sources: [
    { source: "РЭС" }, { source: "Второй РЭС", equipment: "ф.621-18", energyObject: "ПС Берёзовая" }
  ] };
  const changed = { id: first.id, sources: [{ source: "РЭС", equipment: "ВЛ-0,4 кВ", energyObject: "ПС Новая" }] };
  const planned = { id: "91236", sources: [{ source: "РЭС", energyObject: "Ячейка ф.621-18" }] };
  const unrelated = { id: "91237", sources: [{
    source: "РЭС ф.621-18", disconnectedObjects: ["ф.621-18"], equipment: "ВЛ-0,6 кВ", createdBy: "Берёзовая"
  }] };
  await saveOutageReports("emergency", [
    { id: "asset-in", at: t + 300_000, records: [first, unrelated] },
    { id: "asset-edited", at: t + 301_000, records: [changed, unrelated] },
    { id: "asset-out", at: t + 302_000, records: [unrelated] }
  ]);
  await saveOutageReports("planned", [{ id: "asset-planned", at: t + 303_000, records: [planned] }]);
  const ids = (result) => result.items.map((row) => row.id).sort();
  for (const q of ["621-18", " Ф. 621 – 18 "]) {
    const result = await query({ q });
    assert.deepEqual(ids(result), ["91235", "91236"]);
    assert.equal(result.total, 2);
    const historic = result.items.find((row) => row.id === first.id);
    assert.equal(historic.active, false);
    assert.deepEqual(historic.match, { field: "equipment", value: "ф.621-18" });
    assert.equal(result.items.find((row) => row.id === planned.id).match.field, "energyObject");
  }
  assert.deepEqual(ids(await query({ q: "621-18", kind: "planned" })), [planned.id]);
  assert.deepEqual(ids(await query({ q: "березов" })), [first.id]);
  assert.deepEqual(ids(await query({ q: "вл-0,4 кВ" })), [first.id]);
  assert.deepEqual(ids(await query({ q: "березов; Ячейка; #91237" })), ["91235", "91236", "91237"]);
  assert.deepEqual(ids(await query({ q: "несуществующий объект" })), []);
});

test("Маршрут истории требует доступ в Центр управления", async () => {
  assert.equal((await request({})).status, 401);
  assert.equal((await request({}, "reader")).status, 403);
  const ok = await request({ q: "018" }, "developer");
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).items.filter((row) => row.id === "018").length, 2);
  assert.equal((await request({ kind: "planned", id: "unknown" }, "developer")).status, 404);
});

test("Архив и карточка доступны читателю мониторинга с действующей сессией MAX", async () => {
  process.env.MAX_BOT_TOKEN = "test-monitoring-bot";
  const auth = "auth_date=" + Math.floor(Date.now() / 1000);
  const key = createHmac("sha256", "WebAppData").update(process.env.MAX_BOT_TOKEN).digest();
  const init = auth + "&hash=" + createHmac("sha256", key).update(auth).digest("hex");
  const headers = {
    "X-App-Session": createSessionToken({ username: "reader", fullName: "Тест" }),
    "X-Max-Init-Data": init
  };
  const path = "http://local/api/outages?archive=1";
  assert.equal((await router.fetch(new Request(path))).status, 401);
  assert.equal((await router.fetch(new Request(path, { headers: { "X-App-Session": headers["X-App-Session"] } }))).status, 401);
  const today = new Date(Date.now() + 10_800_000).toISOString().slice(0,10);
  const xlsx = path + "&format=xlsx&from=" + today + "&to=" + today;
  assert.equal((await router.fetch(new Request(xlsx))).status, 401);
  assert.equal((await router.fetch(new Request(xlsx, { headers: { "X-App-Session": headers["X-App-Session"] } }))).status, 401);
  assert.equal((await router.fetch(new Request(path + "&format=xlsx&from=bad&to=bad", { headers }))).status, 400);
  for (const selection of ["&columns=", "&columns=unknown", "&columns=id&sheets=unknown"]) {
    assert.equal((await router.fetch(new Request(xlsx + selection, { headers }))).status, 400);
  }
  const download = await router.fetch(new Request(xlsx + "&q=несуществующий&kind=planned&page=2", { headers }));
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition"),/attachment/);
  assert.match(download.headers.get("content-type"),/spreadsheetml/);
  assert.equal(Buffer.from(await download.arrayBuffer()).readUInt32LE(0),0x04034b50);
  const list = await router.fetch(new Request(path + "&q=018", { headers }));
  assert.equal(list.status, 200);
  assert.ok((await list.json()).items.some((row) => row.id === "018"));
  const detail = await router.fetch(new Request(path + "&kind=emergency&id=018", { headers }));
  assert.equal(detail.status, 200);
  assert.ok((await detail.json()).item.events.some((event) => event.type === "changed"));
  await setSystemState({ mode: "maintenance", actor: "test" });
  try {
    assert.equal((await router.fetch(new Request(path, { headers }))).status, 503);
    assert.equal((await router.fetch(new Request(xlsx, { headers }))).status, 503);
  } finally {
    await setSystemState({ mode: "normal", actor: "test" });
  }
});
