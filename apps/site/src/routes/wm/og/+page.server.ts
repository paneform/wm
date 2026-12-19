import { dev } from "$app/env";
import { error } from "@sveltejs/kit";

export const prerender = false;
export const trailingSlash = "ignore";

export function load() {
  if (!dev) error(404, "Not found");
}
