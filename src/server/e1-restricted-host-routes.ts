/**
 * Restricted E1 executor host inventory (`WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1`).
 *
 * Such an instance holds encrypted-workspace keys, so nothing may run arbitrary processes beside the
 * restricted executors: no terminal/PTY (including the WebSocket upgrade), no managed app processes
 * and no pipelines, whether addressed directly or through owner space. Native agent sessions are
 * already refused by ProcessManager on the same flag.
 */

const RESTRICTED_ROUTE = /^\/api\/(?:owners\/[^/]+\/)?(terminal|apps|pipelines)(?:\/|$)/;

export function restrictedHostRouteRefusal(pathname: string, restrictedHost: boolean): Response | null {
  if (!restrictedHost) return null;
  const match = RESTRICTED_ROUTE.exec(pathname);
  if (!match) return null;
  return Response.json({
    error: `${match[1]} is disabled on a restricted encrypted-executor host`,
    code: "e1_restricted_executor_host",
  }, { status: 403 });
}
