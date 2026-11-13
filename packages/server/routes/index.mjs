import { systemRoutes } from './system.mjs';
import { authRoutes } from './auth.mjs';
import { workspaceRoutes } from './workspace.mjs';
import { linearRoutes } from './linear.mjs';
import { organizationRoutes } from './organization.mjs';
import { issuesRoutes } from './issues.mjs';
import { planningRoutes } from './planning.mjs';
import { attachmentsRoutes } from './attachments.mjs';
import { integrationsRoutes } from './integrations.mjs';

// First match wins, so overlapping patterns (for example imports/linear/bind before the
// imports/linear/<run> pattern) keep their relative order across and within groups.
// A route names an exact `path` or a `pattern`, optionally narrowed by `method` (string or list);
// a route without `method` receives every method and answers unsupported ones itself.
const routes = [
  ...systemRoutes,
  ...authRoutes,
  ...workspaceRoutes,
  ...linearRoutes,
  ...organizationRoutes,
  ...issuesRoutes,
  ...planningRoutes,
  ...attachmentsRoutes,
  ...integrationsRoutes,
];

function matchesMethod(route, method) {
  return route.method === undefined || [].concat(route.method).includes(method);
}
function matchesPath(route, path) {
  return route.path === undefined ? route.pattern.test(path) : route.path === path;
}
const matches = (route, context) =>
  route.match
    ? route.match(context)
    : matchesPath(route, context.path) && matchesMethod(route, context.method);

export const findRoute = (context) => routes.find((route) => matches(route, context));
