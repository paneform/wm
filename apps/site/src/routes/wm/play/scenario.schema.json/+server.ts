import { scenarioJsonSchema } from "@paneform/layout-browser";
import { PLAYGROUND_ENABLED, VERCEL_ENV } from "$app/env/private";
import { json } from "@sveltejs/kit";
import { requirePlayground } from "#lib/server/playground.js";

export const prerender = false;

const env = { PLAYGROUND_ENABLED, VERCEL_ENV };

export function GET() {
  requirePlayground(env);
  return json(scenarioJsonSchema);
}
