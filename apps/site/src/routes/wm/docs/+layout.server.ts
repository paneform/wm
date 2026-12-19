import { PLAYGROUND_ENABLED, VERCEL_ENV } from "$app/env/private";
import { playgroundEnabled } from "#lib/server/playground.js";
import type { LayoutServerLoad } from "./$types";

const env = { PLAYGROUND_ENABLED, VERCEL_ENV };

export const load: LayoutServerLoad = () => ({ playgroundEnabled: playgroundEnabled(env) });
