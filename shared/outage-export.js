// Одинаковые названия, порядок и начальный выбор в форме MAX и в книге Excel.
(() => {
  const columns = [
    { id: "id", label: "Номер отключения", width: 20, style: "id", checked: true },
    { id: "name", label: "Наименование", width: 40, checked: true },
    { id: "createdAt", label: "Время создания", width: 23, style: "archiveTime", checked: true },
    { id: "disconnectedObjects", label: "Обесточенные объекты", width: 48, checked: true },
    { id: "kind", label: "Вид отключения", width: 18 },
    { id: "source", label: "РЭС / источник", width: 34 },
    { id: "equipment", label: "Оборудование", width: 35 },
    { id: "energyObject", label: "Энергообъект", width: 35 },
    { id: "createdBy", label: "Создал", width: 28 },
    { id: "appeals", label: "Обращений", width: 15 },
    { id: "carry", label: "Активно на начало", width: 18 },
    { id: "active", label: "На конец периода", width: 19 },
    { id: "firstSeen", label: "Первое появление в периоде", width: 24, style: "archiveTime" },
    { id: "lastRestored", label: "Последнее включение в периоде", width: 24, style: "archiveTime" },
    { id: "appearances", label: "Появлений в периоде", width: 15, style: "num" },
    { id: "changes", label: "Изменений", width: 14, style: "num" },
    { id: "extraFields", label: "Дополнительные поля", width: 40 }
  ];
  const sheets = [
    { id: "summary", label: "Сводка" },
    { id: "daily", label: "По дням" },
    { id: "timeline", label: "Хронология со всеми изменениями" }
  ];
  const config = { columns, sheets };
  if (typeof module === "object" && module.exports) module.exports = config;
  else window.OutageArchiveExport = config;
})();
