import { layouts } from "./avr-reader.js";

const normalize = (v) =>
  String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\s+/g, " ");
const key = (row, fields) => JSON.stringify(fields.map((i) => normalize(row[i])));

function groups(items, makeKey) {
  const result = new Map();
  for (const item of items) {
    const k = makeKey(item);
    if (!k) continue;
    if (!result.has(k)) result.set(k, []);
    result.get(k).push(item);
  }
  return result;
}

function pairRows(kind, previous, rows) {
  const current = rows.map((row) => ({ row, signature: JSON.stringify(row) }));
  const taken = new Set();
  function pair(makeKey, identical = false) {
    const old = groups(
      previous.filter((x) => !taken.has(x)),
      makeKey,
    );
    for (const [k, fresh] of groups(
      current.filter((x) => !x.prior),
      makeKey,
    )) {
      const earlier = old.get(k);
      if (!earlier || (!identical && (earlier.length !== 1 || fresh.length !== 1))) continue;
      for (let i = 0; i < Math.min(earlier.length, fresh.length); i++) {
        taken.add(earlier[i]);
        fresh[i].prior = earlier[i];
      }
    }
  }
  pair((x) => x.signature, true);
  if (kind === "high") {
    pair((x) => normalize(x.row[0]));
    pair((x) => x.row[5] != null && x.row[2] && key(x.row, [1, 2, 5]));
  } else {
    // Одно время может соответствовать нескольким линиям. Сначала исключаем точные
    // повторы. Исправление названия или участка связываем лишь при однозначной паре.
    for (const indexes of [
      [1, 2, 6, 4, 5],
      [1, 2, 6, 4],
      [1, 2, 6, 5],
    ]) {
      pair((x) => x.row[6] != null && x.row[indexes.at(-1)] && key(x.row, indexes));
    }
  }
  return { current, missing: previous.filter((x) => !taken.has(x)) };
}

export const hasFact = (value) =>
  value !== null && value !== undefined && !/^(?:\s*|[-—–]|нет)$/i.test(String(value).trim());
const amount = (value) =>
  Number(
    String(value ?? "")
      .replace(/\s/g, "")
      .replace(",", "."),
  ) || 0;
const counters = () => ({ records: 0, open: 0, people: 0, tp: 0 });

export function createAvrStats() {
  const previous = { low: [], high: [] },
    versions = { low: [], high: [] };
  const trends = [],
    changes = [],
    logs = [],
    branches = new Map();
  let lastLogs = new Map(),
    nextID = 0;
  function consume(parsed, file) {
    const no = trends.length + 1;
    const trend = { no, at: file.at, file: file.name, added: 0, changed: 0, missing: 0, restored: 0 };
    for (const [kind, schema] of Object.entries(layouts)) {
      const counts = (trend[kind] = counters());
      const { current, missing } = pairRows(kind, previous[kind], parsed[kind]);
      const byBranch = new Map();
      for (const x of current) {
        const { row, prior } = x;
        x.id = prior?.id || ++nextID;
        if (prior?.signature === x.signature) {
          x.version = prior.version;
          x.version.to = no;
        } else {
          x.version = { id: x.id, from: no, to: no, row };
          versions[kind].push(x.version);
          if (!prior && no > 1) {
            trend.added++;
            changes.push({ no, kind, id: x.id, asset: row[schema.asset], event: "Появилась запись" });
          }
          if (prior) {
            trend.changed++;
            if (!hasFact(prior.row[schema.end]) && hasFact(row[schema.end])) trend.restored++;
            row.forEach((v, i) => {
              if (v !== prior.row[i])
                changes.push({
                  no,
                  kind,
                  id: x.id,
                  asset: row[schema.asset],
                  event: "Правка",
                  field: i,
                  before: prior.row[i],
                  after: v,
                });
            });
          }
        }
        const name = String(row[schema.branch] ?? "").trim() || "Не указан";
        if (!byBranch.has(name)) byBranch.set(name, counters());
        for (const sum of [counts, byBranch.get(name)]) {
          sum.records++;
          if (!hasFact(row[schema.end])) {
            sum.open++;
            sum.people += amount(row[schema.population]);
            sum.tp += amount(row[schema.tp]);
          }
        }
        // Ссылки на старый снимок нельзя удерживать цепочкой через весь период.
        delete x.prior;
      }
      for (const old of missing)
        changes.push({ no, kind, id: old.id, asset: old.row[schema.asset], event: "Выбыла из файла" });
      trend.missing += missing.length;
      previous[kind] = current;
      for (const [name, stats] of byBranch) {
        const k = JSON.stringify([kind, name]);
        if (!branches.has(k))
          branches.set(k, { name, kind, first: counters(), last: counters(), lastNo: 0, peak: 0 });
        const entry = branches.get(k);
        if (no === 1) entry.first = stats;
        entry.last = stats;
        entry.lastNo = no;
        entry.peak = Math.max(entry.peak, stats.open);
      }
    }
    const newLogs = new Map(),
      occurrences = new Map();
    for (const row of parsed.log) {
      const signature = JSON.stringify(row),
        ordinal = occurrences.get(signature) || 0;
      occurrences.set(signature, ordinal + 1);
      const k = signature + "#" + ordinal;
      const version = lastLogs.get(k) || { from: no, to: no, row };
      if (!lastLogs.has(k)) logs.push(version);
      version.to = no;
      newLogs.set(k, version);
    }
    lastLogs = newLogs;
    trends.push(trend);
    return trend;
  }
  return { consume, trends, versions, changes, logs, branches };
}
