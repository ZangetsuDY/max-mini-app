import { getSession } from "../../lib/security.js";
import { resolveSessionAccess } from "../../lib/access-control.js";
import { bufferPanel, saveBufferConfig, retryRequest } from "../../lib/request-buffer.js";

const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
export default {
  async fetch(request) {
    const session = getSession(request);
    if (!session) return json({ error: "Требуется авторизация" }, 401);
    if (!(await resolveSessionAccess(session))?.isDeveloper) return json({ error: "Недостаточно прав" }, 403);
    const page = new URL(request.url).searchParams.get("page");
    if (request.method === "POST") {
      try {
        const input = await request.json();
        if (input.action === "retry") await retryRequest(input.id);
        else if (input.action === "save") await saveBufferConfig(input);
        else return json({ error: "Неизвестная операция" }, 400);
      } catch (error) { return json({ error: error.message }, 400); }
    } else if (request.method !== "GET") return json({ error: "Метод не поддерживается" }, 405);
    return json(await bufferPanel(page));
  },
};
