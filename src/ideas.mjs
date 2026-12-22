// Доска идей и багов Retensy (retensy.com/ideas): поиск, создание, голос, комментарии; модерация - администраторам.

const TYPES = ["IDEA", "BUG", "IMPROVEMENT"];
const SECTIONS = ["BOTS", "SHOP", "SITES", "AI_MANAGER", "BROADCASTS", "BOOKING", "INTEGRATIONS", "GROW", "BILLING", "MCP", "OTHER"];
const STATUSES = ["NEW", "REVIEW", "PLANNED", "IN_PROGRESS", "DONE", "DECLINED", "DUPLICATE"];

const ID = { type: "string", description: "номер карточки (idea_list)" };
const tool = (name, description, properties = {}, required = []) => ({ name, description, inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) } });

export const IDEA_TOOLS = [
  tool("idea_list", "Карточки доски идей и багов retensy.com/ideas (GET /api/public/ideas): поиск и фильтры, по 20 на странице. sort: popular (по умолчанию), new, shipped (недавно добавленные и исправленные). Перед idea_create ищи здесь похожие по q.",
    { q: { type: "string" }, sort: { type: "string", enum: ["popular", "new", "shipped"] }, type: { type: "string", enum: TYPES },
      section: { type: "string", enum: SECTIONS }, status: { type: "string", enum: STATUSES }, page: { type: "integer", minimum: 0 } }),
  tool("idea_get", "Карточка доски целиком: описание, статус, ответ команды, комментарии.", { id: ID }, ["id"]),
  tool("idea_create", "Создать карточку на публичной доске (POST /api/ideas), ее видят все, поэтому без персональных данных и только по просьбе пользователя. Сначала найди похожие (idea_list q) и предложи проголосовать. Для BUG обязательны expected и actual. title 8-120 символов, body от 10.",
    { type: { type: "string", enum: TYPES }, section: { type: "string", enum: SECTIONS }, title: { type: "string" }, body: { type: "string", description: "что хочется или шаги воспроизведения" },
      expected: { type: "string" }, actual: { type: "string" } }, ["type", "section", "title", "body"]),
  tool("idea_vote", "Проголосовать за карточку (on=false - снять голос). Один голос на пользователя.", { id: ID, on: { type: "boolean" } }, ["id"]),
  tool("idea_comment", "Публичный комментарий к карточке.", { id: ID, text: { type: "string" } }, ["id", "text"]),
  tool("idea_moderate", "Только администратор Retensy: статус карточки (подписанные и проголосовавшие получат уведомление; для DUPLICATE нужен duplicateOf), закрепленный ответ команды (reply, пустая строка убирает), скрытие (hidden). Видно людям - только после согласия пользователя (confirm:true).",
    { id: ID, status: { type: "string", enum: STATUSES }, duplicateOf: { type: "string" }, reply: { type: "string" }, hidden: { type: "boolean" },
      confirm: { type: "boolean", description: "true - после явного согласия пользователя" } }, ["id", "confirm"]),
];

export const IDEA_NAMES = new Set(IDEA_TOOLS.map((t) => t.name));

/** Исполнитель инструментов доски; null - инструмент не отсюда. */
export function createIdeas({ api }) {
  const card = (id) => {
    const n = String(id ?? "").replace(/^#/, "");
    if (!/^\d+$/.test(n)) throw new Error("id - номер карточки, например 12");
    return `/api/ideas/${n}`;
  };
  const post = (path, body) => api(path, { method: "POST", body });
  return async (name, a = {}) => {
    switch (name) {
      case "idea_list": {
        const p = new URLSearchParams();
        for (const k of ["q", "sort", "type", "section", "status", "page"]) if (a[k] !== undefined && a[k] !== "") p.set(k, String(a[k]));
        return api(`/api/public/ideas${p.size ? `?${p}` : ""}`);
      }
      case "idea_get": return api(card(a.id).replace("/api/", "/api/public/"));
      case "idea_create": return post("/api/ideas", { type: a.type, section: a.section, title: a.title, body: a.body, expected: a.expected, actual: a.actual });
      case "idea_vote": return post(`${card(a.id)}/vote`, { on: a.on !== false });
      case "idea_comment": return post(`${card(a.id)}/comments`, { text: a.text });
      case "idea_moderate": {
        const base = card(a.id);
        if (a.confirm !== true) throw new Error("Нужно confirm:true после явного согласия пользователя");
        if (a.status === undefined && a.reply === undefined && a.hidden === undefined) throw new Error("Передай status, reply или hidden");
        const done = {};
        // ответ раньше статуса: уведомление о статусе ведет на карточку, где ответ уже есть
        if (a.reply !== undefined) done.reply = await post(`${base}/reply`, { text: a.reply });
        if (a.status !== undefined) done.status = await post(`${base}/status`, { status: a.status, duplicateOf: a.duplicateOf });
        if (a.hidden !== undefined) done.hidden = await post(`${base}/hidden`, { hidden: a.hidden });
        return done;
      }
      default: return null;
    }
  };
}
