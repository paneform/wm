import { PLAYGROUND_ENABLED, VERCEL_ENV } from "$app/env/private";
import { dev } from "$app/env";
import { isPlaygroundPath, requirePlayground } from "#lib/server/playground.js";
import { error } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";

const env = { PLAYGROUND_ENABLED, VERCEL_ENV };

export const handle: Handle = async ({ event, resolve }) => {
  // Data requests can skip layout loads, so enforce the boundary before routing.
  const path = event.route.id ?? event.url.pathname;
  if (!dev && (path === "/wm/og" || path.startsWith("/wm/og/"))) error(404, "Not found");
  const playground = isPlaygroundPath(path);
  if (!playground) return resolve(event);
  requirePlayground(env);
  const resolved = await resolve(event);
  const response = new Response(resolved.body, resolved);
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-robots-tag", "noindex, nofollow");
  return response;
};
