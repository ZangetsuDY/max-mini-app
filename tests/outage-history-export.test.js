import test from "node:test";
import assert from "node:assert/strict";
import exportConfig from "../shared/outage-export.js";
import { inflateRawSync } from "node:zlib";
import { outageExportPeriod } from "../lib/outage-history.js";
import { summarizeOutagePeriod, buildOutageHistoryWorkbook, outageWorkbookOptions } from "../lib/outage-history-workbook.js";

const now = Date.parse("2026-12-07T21:30:00Z");
const period = outageExportPeriod("2026-12-05", "2026-12-06", now);
const state = (name) => ({ sources: [{ source: "РЭС", equipment: name, appeals: 3, extraFields: [["Район", "Север"]] }] });
const event = (type, ms, name) => ({ type, at: period.start + ms, ...(type === "restored" ? {} : { state: state(name) }) });
const day = 86400000;
const data = { period, reportCounts: {
  emergency: new Map([[period.first-1, 1], [period.first, 4], [period.last, 1]]),
  planned: new Map([[period.first-1, 2]])
}, items: [
  { id: "0018", kind: "emergency", events: [event("appeared",-1,"Старая"), event("changed",1000,"Новая"), event("restored",2000),
    event("returned",3000,"Вторая"), event("restored",day), event("returned",2*day,"Вне периода")] },
  { id: "0018", kind: "planned", events: [event("appeared",-1000,"Плановая"), event("changed",2*day,"Будущая правка")] },
  { id: "99", kind: "emergency", events: [event("appeared",-2000,"До"), event("restored",-1)] },
  { id: "88", kind: "emergency", events: [event("appeared",2*day,"После")] }
] };

test("Период Excel ограничен 45 московскими датами включительно, в том числе в полночь", () => {
  assert.ok(outageExportPeriod("2026-10-25","2026-12-08",now));
  assert.ok(outageExportPeriod("2026-12-08","2026-12-08",now));
  for (const [from,to] of [["2026-10-24","2026-12-07"],["2026-12-05","2026-12-09"],["2026-12-06","2026-12-05"],
    ["2026-11-31","2026-12-05"],["2026-12-01",null],["",""]]) assert.equal(outageExportPeriod(from,to,now),null);
  assert.equal(period.start,Date.parse("2026-12-04T21:00:00Z"));
  assert.equal(period.end,Date.parse("2026-12-06T21:00:00Z"));
});

test("За период учтены переходящие, повторные и оба вида с одинаковым номером, без будущих данных", () => {
  const { records, events, days, totals } = summarizeOutagePeriod(data);
  assert.deepEqual(records.map((r) => [r.id, r.kind, r.active, r.state.sources[0].equipment]), [
    ["0018","emergency",false,"Вторая"],["0018","planned",true,"Плановая"]
  ]);
  assert.equal(events.length,6);
  assert.equal(events.filter((e) => e.type === "baseline").length,2);
  assert.equal(totals.emergency.unique,1);
  assert.deepEqual(days.filter((d) => d.kind === "emergency").map((d) => [d.open,d.returned,d.changed,d.restored,d.close]),
    [[1,1,1,1,1],[1,0,0,1,0]]);
  assert.ok(days.filter((d) => d.kind === "planned").every((d) => d.close === 1 && d.reports === 0));
  const unknown = summarizeOutagePeriod({ ...data, items: [], reportCounts: { emergency: new Map(), planned: new Map([[period.first,1]]) } });
  assert.equal(unknown.totals.emergency.close,null);
  assert.equal(unknown.totals.planned.close,0);
  const oldest = summarizeOutagePeriod({ ...data, items: [{ id: "007", kind:"planned", events:[event("baseline",0,"Переходящее")] }] });
  assert.equal(oldest.totals.planned.carry,1);
  assert.equal(oldest.totals.planned.appeared,0);
  assert.equal(oldest.events.length,1);
});

function partsOf(zip) {
  const parts = new Map();
  let i = 0;
  while (zip.readUInt32LE(i) === 0x04034b50) {
    const size = zip.readUInt32LE(i+18), nameLen = zip.readUInt16LE(i+26);
    const start = i+30+nameLen+zip.readUInt16LE(i+28);
    assert.equal(zip.readUInt16LE(i+8),8);
    parts.set(zip.toString("utf8",i+30,i+30+nameLen),inflateRawSync(zip.subarray(start,start+size)).toString());
    i = start+size;
  }
  return parts;
}

test("При выборе всех параметров доступны четыре листа, числовые даты и история изменений", () => {
  const params = new URLSearchParams({
    columns: exportConfig.columns.map(c => c.id).join(","),
    sheets: exportConfig.sheets.map(s => s.id).join(",")
  });
  const parts = partsOf(buildOutageHistoryWorkbook(data, outageWorkbookOptions(params)));
  for (const name of ["Сводка","По дням","Отключения","Хронология"]) assert.ok(parts.get("xl/workbook.xml").includes(name));
  const registry = parts.get("xl/worksheets/sheet1.xml"), timeline = parts.get("xl/worksheets/sheet4.xml");
  assert.match(registry,/0018/); assert.match(registry,/Вторая/); assert.match(registry,/Плановая/); assert.match(registry,/Район/);
  assert.doesNotMatch(timeline,/Вне периода|Будущая правка/); assert.match(timeline,/Старая/); assert.match(timeline,/Новая/);
  assert.match(timeline,/autoFilter/); assert.match(timeline,/state="frozen"/);
  assert.match(parts.get("xl/worksheets/sheet3.xml"),/<conditionalFormatting /);
  assert.match(parts.get("xl/styles.xml"),/dd.mm.yyyy hh:mm:ss/);
});


test("Базовый Excel содержит один лист и ровно четыре столбца из выбранного периода", () => {
  const sources = [{ source:"Учебный РЭС", createdAt:"05.12.2026 07:45", equipment:"ВЛ-1", energyObject:"ПС 2",
    disconnectedObjects:["ТП-1","ТП-2"], createdBy:"Скрытый автор", extraFields:[["Наименование","Линия 1"]] }];
  const item = {id:"0001",kind:"emergency",events:[{at:period.start,type:"appeared",state:{sources}}]};
  function registry() {
    const parts = partsOf(buildOutageHistoryWorkbook({...data,items:[item]}));
    assert.deepEqual([...parts.keys()].filter(k=>/^xl\/worksheets\/sheet\d+\.xml$/.test(k)),["xl/worksheets/sheet1.xml"]);
    return parts.get("xl/worksheets/sheet1.xml");
  }
  const xml = registry();
  const header = xml.match(/<row r="5"[^>]*>(.*?)<\/row>/s)[1];
  assert.deepEqual([...header.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map(m=>m[1]),
    ["Номер отключения","Наименование","Время создания","Обесточенные объекты"]);
  assert.match(xml,/A5:D6/);
  assert.match(xml,/>0001</); assert.match(xml,/>Линия 1</); assert.match(xml,/>ТП-1, ТП-2</);
  const number = xml.match(/<c r="C6"[^>]*><v>([^<]+)<\/v>/)[1];
  assert.ok(Math.abs(Number(number)-(Date.UTC(2026,11,5,7,45)/86400000+25569))<1e-8);
  assert.doesNotMatch(xml,/Скрытый автор|Учебный РЭС|ПС 2|ВЛ-1/);
  sources[0].extraFields = []; assert.match(registry(),/>ВЛ-1</);
  sources[0].equipment = "—"; assert.match(registry(),/>ПС 2</);
  sources[0].createdAt = ""; assert.match(registry(),/<c r="C6" s="\d+"\/>/);
});

test("Можно выбрать один столбец и независимые листы, пустой или неизвестный выбор отклоняется", () => {
  const options = q => outageWorkbookOptions(new URLSearchParams(q));
  const parts = partsOf(buildOutageHistoryWorkbook(data, options("columns=appeals,appeals&sheets=daily")));
  assert.ok(parts.get("xl/workbook.xml").includes('name="По дням"'));
  assert.doesNotMatch(parts.get("xl/workbook.xml"),/Хронология|Сводка/);
  const registry = parts.get("xl/worksheets/sheet1.xml");
  assert.match(registry,/autoFilter ref="A5:A7"/); assert.doesNotMatch(registry,/mergeCell ref="A1:A1"|r="B6"|>0018</);
  for (const q of ["columns=","columns=id,wrong","columns=id&sheets=wrong"]) assert.throws(()=>options(q));
});
