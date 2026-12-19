import { defineEnvVars } from "@sveltejs/kit/env";

export const variables = defineEnvVars({
  PLAYGROUND_ENABLED: {
    description: "Enables the request-gated playground routes outside production.",
    schema: (value) => value,
  },
  VERCEL_ENV: {
    description: "Vercel deployment environment; playgrounds stay disabled in production.",
    schema: (value) => value,
  },
});
