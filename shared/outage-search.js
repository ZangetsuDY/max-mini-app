// Один и тот же поиск для архива на сервере и автономного деморежима в браузере.
(() => {
  const assetIndex = new WeakMap();

  function normalize(value) {
    return String(value ?? "").toLowerCase().replace(/ё/g, "е")
      .replace(/\s*[-‐‑‒–—−]\s*/g, "-").replace(/\s*\.\s*/g, ".")
      .replace(/\s+/g, " ").trim();
  }

  function assetsOf(item) {
    if (assetIndex.has(item)) return assetIndex.get(item);
    const assets = new Map();
    // Новейшая сводка первой, чтобы в списке показать последнее из совпадений.
    for (let i = item.events.length - 1; i >= 0; i--) {
      for (const row of item.events[i].state?.sources || []) {
        for (const field of ["equipment", "energyObject"]) {
          const value = row[field];
          const text = normalize(value);
          if (text && !assets.has(text)) assets.set(text, { field, value, text });
        }
      }
    }
    const entries = [...assets.values()];
    assetIndex.set(item, entries);
    return entries;
  }

  function filter(items, kind, query) {
    // Запятая может быть частью обозначения оборудования, например «ВЛ-0,4 кВ».
    const terms = normalize(query).split(";").map((part) => part.trim()).filter(Boolean);
    const numbers = terms.map((term) => term.replace(/^[№#]\s*/, "")).filter(Boolean);
    const result = [];
    for (const item of items) {
      if (kind && item.kind !== kind) continue;
      if (!terms.length || numbers.some((number) => item.id.includes(number))) {
        result.push({ item });
        continue;
      }
      const asset = assetsOf(item).find(({ text }) => terms.some((term) => text.includes(term)));
      if (asset) result.push({ item, match: { field: asset.field, value: asset.value } });
    }
    return result;
  }

  function listRow({ item, match }) {
    const { id, kind, active, changedAt, state } = item;
    return { id, kind, active, changedAt, sources: [...new Set(state.sources.map((row) => row.source))], match };
  }

  const search = { filter, listRow };
  if (typeof module === "object" && module.exports) module.exports = search;
  else window.OutageArchiveSearch = search;
})();
