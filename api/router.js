import login from "../handlers/login.js";
import logout from "../handlers/logout.js";
import me from "../handlers/me.js";
import outages from "../handlers/outages.js";
import dispatcher from "../handlers/dispatcher.js";
import executiveMonitoring from "../handlers/executive-monitoring.js";
import excelExports from "../handlers/excel-exports.js";
import requestsDetails from "../handlers/requests-details.js";
import workordersDetails from "../handlers/workorders-details.js";
import workordersHistory from "../handlers/workorders-history.js";
import workordersExport from "../handlers/workorders-export.js";
import heartbeat from "../handlers/heartbeat.js";
import system from "../handlers/system.js";
import branchChats from "../handlers/branch-chats.js";

import adminRequestBuffer from "../handlers/admin/request-buffer.js";
import adminDashboard from "../handlers/admin/dashboard.js";
import adminSystem from "../handlers/admin/system.js";
import adminAccess from "../handlers/admin/access.js";
import adminRoles from "../handlers/admin/roles.js";
import adminUserRoles from "../handlers/admin/user-roles.js";
import adminUsers from "../handlers/admin/users.js";
import adminDispatcherConfig from "../handlers/admin/dispatcher-config.js";
import adminOutageHistory from "../handlers/admin/outage-history.js";
import adminOutageConfig from "../handlers/admin/outage-config.js";
import adminExcelExportConfig from "../handlers/admin/excel-export-config.js";
import adminOutagesExport from "../handlers/admin/outages-export.js";
import adminRolesExport from "../handlers/admin/roles-export.js";
import adminBranchChats from "../handlers/admin/branch-chats.js";
import adminLenenergoSite from "../handlers/admin/lenenergo-site.js";
import adminWorkordersPrepared from "../handlers/admin/workorders-prepared.js";

const ROUTES = new Map([
  ["login", login],
  ["logout", logout],
  ["me", me],
  ["outages", outages],
  ["dispatcher", dispatcher],
  ["executive-monitoring", executiveMonitoring],
  ["excel-exports", excelExports],
  ["requests-details", requestsDetails],
  ["workorders-details", workordersDetails],
  ["workorders-history", workordersHistory],
  ["workorders-export", workordersExport],
  ["heartbeat", heartbeat],
  ["system", system],
  ["branch-chats", branchChats],
  ["admin/request-buffer", adminRequestBuffer],
  ["admin/dashboard", adminDashboard],
  ["admin/system", adminSystem],
  ["admin/access", adminAccess],
  ["admin/roles", adminRoles],
  ["admin/user-roles", adminUserRoles],
  ["admin/users", adminUsers],
  ["admin/dispatcher-config", adminDispatcherConfig],
  ["admin/outage-history", adminOutageHistory],
  ["admin/outage-config", adminOutageConfig],
  ["admin/excel-export-config", adminExcelExportConfig],
  ["admin/outages-export", adminOutagesExport],
  ["admin/roles-export", adminRolesExport],
  ["admin/branch-chats", adminBranchChats],
  ["admin/lenenergo-site", adminLenenergoSite],
  ["admin/workorders-prepared", adminWorkordersPrepared]
]);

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
    const url = new URL(request.url);

    // Vercel rewrites /api/... -> /api/router?route=...
    // Original query params (for example division=ves) are preserved.
    let route = String(
      url.searchParams.get("route") || ""
    )
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();

    // Fallback for direct/local calls such as /api/router?route=login.
    if (!route) {
      route = url.pathname
        .replace(/^\/api\//, "")
        .replace(/^\/+|\/+$/g, "")
        .toLowerCase();
    }

    const handler = ROUTES.get(route);

    if (!handler?.fetch) {
      return json(
        {
          error: "API route not found",
          route
        },
        404
      );
    }

    return handler.fetch(request);
  }
};
