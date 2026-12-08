import { getOutageHistory, getOutagePeriodData, outageExportPeriod } from "../lib/outage-history.js";
import {
  validateMaxInitData,
  getSession
} from "../lib/security.js";

import {
  getSystemState
} from "../lib/runtime-store.js";

import {
  resolveSessionAccess,
  hasPanel
} from "../lib/access-control.js";

import {
  getOutageDivisions
} from "../lib/outage-config.js";

import {
  getLatestOutageSnapshot as getLatestEmergencyOutageSnapshot,
  aggregateOutageSources as aggregateEmergencyOutageSources
} from "../lib/outage-data.js";

import {
  getLatestOutageSnapshot as getLatestPlannedOutageSnapshot,
  aggregateOutageSources as aggregatePlannedOutageSources
} from "../lib/planned-outage-data.js";

function json(data, status = 200) {
  return new Response(
    JSON.stringify(data),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    }
  );
}

export default {
  async fetch(request) {
    if (request.method !== "GET") {
      return json(
        { error: "Method not allowed" },
        405
      );
    }

    const botToken =
      String(process.env.MAX_BOT_TOKEN || "").trim();

    if (!botToken) {
      return json(
        { error: "На сервере не настроен MAX_BOT_TOKEN" },
        500
      );
    }

    let session;

    try {
      session = getSession(request);
    } catch (error) {
      return json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Ошибка сессии"
        },
        500
      );
    }

    if (!session) {
      return json(
        { error: "Требуется авторизация" },
        401
      );
    }

    const access = await resolveSessionAccess(session);

    if (
      !access ||
      !hasPanel(access, "monitoring")
    ) {
      return json(
        {
          error:
            "У вашей роли нет доступа к панели активных отключений"
        },
        403
      );
    }

    try {
      const systemState = await getSystemState();

      if (
        systemState.mode !== "normal" &&
        !hasPanel(access, "system-control")
      ) {
        const fallback =
          systemState.mode === "maintenance"
            ? "Система временно переведена в режим технических работ."
            : "Система временно остановлена.";

        return json(
          {
            error:
              systemState.message || fallback,
            code: "SYSTEM_UNAVAILABLE",
            system: systemState
          },
          503
        );
      }
    } catch (error) {
      console.error(
        "Не удалось проверить режим системы:",
        error
      );
    }

    const initData =
      request.headers.get("X-Max-Init-Data") || "";

    const validation = validateMaxInitData(
      initData,
      botToken
    );

    if (!validation.ok) {
      return json(
        { error: validation.reason },
        401
      );
    }

    try {
      const url = new URL(request.url);
      if (url.searchParams.get("archive") === "1") {
        if (url.searchParams.get("format") === "xlsx") {
          const period = outageExportPeriod(url.searchParams.get("from"), url.searchParams.get("to"));
          if (!period) return json({ error: "Выберите даты по порядку в пределах последних 45 календарных дней по Москве." }, 400);
          const { buildOutageHistoryWorkbook, outageWorkbookOptions } = await import("../lib/outage-history-workbook.js");
          let options;
          try {
            options = outageWorkbookOptions(url.searchParams);
          } catch (error) {
            return json({ error: error.message }, 400);
          }
          const workbook = buildOutageHistoryWorkbook(await getOutagePeriodData(period), options);
          const name = `Архив_отключений_${period.from}_${period.to}.xlsx`;
          return new Response(workbook, { headers: {
            "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "Content-Disposition": `attachment; filename="outages_${period.from}_${period.to}.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`,
            "Cache-Control": "no-store"
          } });
        }
        const result = await getOutageHistory(url.searchParams);
        return result.item === null
          ? json({ error: "Отключение не найдено за последние 45 дней" }, 404)
          : json(result);
      }

      const kind = String(
        url.searchParams.get("kind") || "emergency"
      ).trim().toLowerCase() === "planned"
        ? "planned"
        : "emergency";
      const overviewOnly = url.searchParams.get("overview") === "1";
      const requestedDivisionId = String(
        url.searchParams.get("division") || ""
      ).trim();
      const includeDetails =
        url.searchParams.get("details") === "1" ||
        Boolean(requestedDivisionId);
      const getSnapshot = kind === "planned"
        ? getLatestPlannedOutageSnapshot
        : getLatestEmergencyOutageSnapshot;
      const aggregateSources = kind === "planned"
        ? aggregatePlannedOutageSources
        : aggregateEmergencyOutageSources;

      if (overviewOnly) {
        const sourceState = await getSnapshot();
        const snapshot = sourceState.snapshot;
        const total = snapshot
          ? Number(
              snapshot.reportedTotal ??
              snapshot.plannedTotal ??
              snapshot.emergencyTotal ??
              0
            )
          : null;

        return json({
          kind,
          configured: Boolean(sourceState.configured),
          status: sourceState.status,
          message: sourceState.message || "",
          stale: Boolean(sourceState.stale),
          cached: Boolean(sourceState.cached),
          total,
          totalAppeals: snapshot?.totalAppeals ?? 0,
          sourceUpdatedAt: snapshot?.sourceUpdatedAt || "",
          updatedAt: new Date().toISOString()
        });
      }

      const [divisions, sourceState] = await Promise.all([
        getOutageDivisions(),
        getSnapshot()
      ]);

      const snapshot = sourceState.snapshot;
      const selectedDivisions = requestedDivisionId
        ? divisions.filter(
            (division) => String(division.id) === requestedDivisionId
          )
        : divisions;

      if (requestedDivisionId && !selectedDivisions.length) {
        return json(
          { error: "Подразделение активных отключений не найдено" },
          404
        );
      }

      const resultDivisions = selectedDivisions.map((division) => {
        const aggregate = aggregateSources(
          snapshot,
          division.sources
        );

        const sourceBreakdown = aggregate.sourceBreakdown.map((source) => ({
          source: source.source,
          label: source.label,
          matched: Boolean(source.matched),
          count: Number(source.count || 0),
          appeals: Number(source.appeals || 0),
          ...(includeDetails
            ? { outages: Array.isArray(source.outages) ? source.outages : [] }
            : {})
        }));

        return {
          id: division.id,
          name: division.name,
          count: aggregate.count,
          appeals: aggregate.appeals,
          detailsLoaded: includeDetails,
          sourceBreakdown
        };
      });

      const total = snapshot
        ? Number(
            snapshot.reportedTotal ??
            snapshot.plannedTotal ??
            snapshot.emergencyTotal ??
            0
          )
        : null;

      return json({
        kind,
        configured: Boolean(sourceState.configured),
        status: sourceState.status,
        message: sourceState.message || "",
        stale: Boolean(sourceState.stale),
        cached: Boolean(sourceState.cached),
        total,
        sourceUpdatedAt:
          snapshot?.sourceUpdatedAt || "",
        messageTimestamp:
          snapshot?.messageTimestamp || null,
        availableDepartments:
          snapshot?.rowCount || 0,
        withoutDepartment:
          snapshot?.withoutDepartment ?? null,
        totalAppeals:
          snapshot?.totalAppeals ?? 0,
        parts:
          snapshot?.parts ?? 1,
        divisions: resultDivisions,
        updatedAt: new Date().toISOString()
      });
    } catch (error) {
      console.error(error);

      return json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Не удалось получить данные активных отключений"
        },
        502
      );
    }
  }
};
