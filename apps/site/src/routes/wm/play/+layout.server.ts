import { PLAYGROUND_ENABLED, VERCEL_ENV } from "$app/env/private";
import { requirePlayground } from "#lib/server/playground.js";
import type { LayoutServerLoad } from "./$types";

const env = { PLAYGROUND_ENABLED, VERCEL_ENV };

// Never emit static playground pages that could bypass the request-time gate.
export const prerender = false;

export const load: LayoutServerLoad = () => {
  requirePlayground(env);
};
