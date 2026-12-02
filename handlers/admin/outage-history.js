import { getSession } from "../../lib/security.js";
import { hasPanel, resolveSessionAccess } from "../../lib/access-control.js";
import { getOutageHistory } from "../../lib/outage-history.js";

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export default {
  async fetch(request) {
    if (request.method !== "GET") return json({ error: "Метод не поддерживается" }, 405);
    try {
      const session = getSession(request);
      if (!session) return json({ error: "Требуется авторизация" }, 401);
      const access = await resolveSessionAccess(session);
      if (!access || !hasPanel(access, "system-control")) return json({ error: "Недостаточно прав" }, 403);
      const result = await getOutageHistory(new URL(request.url).searchParams);
      if (result.item === null) return json({ error: "Отключение не найдено за последние 45 дней" }, 404);
      return json(result);
    } catch (error) {
      console.error("Архив отключений:", error);
      return json({ error: "Не удалось загрузить историю отключений" }, 500);
    }
  }
};
