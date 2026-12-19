import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import adapter from "@sveltejs/adapter-vercel";
import { sveltekit } from "@sveltejs/kit/vite";
import { mdsvex } from "mdsvex";
import { bundledLanguages, bundledLanguagesAlias, createHighlighter } from "shiki";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

function collectDocumentLanguages(dir: string, languages: Set<string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDocumentLanguages(entryPath, languages);
      continue;
    }
    if (!entry.name.endsWith(".svx")) continue;
    const source = readFileSync(entryPath, "utf8");
    for (const match of source.matchAll(/^```([^\s`]*)/gm)) {
      const language = match[1];
      if (
        language !== undefined &&
        language !== "" &&
        (Object.hasOwn(bundledLanguages, language) ||
          Object.hasOwn(bundledLanguagesAlias, language))
      ) {
        languages.add(language);
      }
    }
  }
}

async function createShikiHighlighter() {
  const languages = new Set<string>(["text"]);
  collectDocumentLanguages(path.join(rootDir, "src"), languages);
  const highlighter = await createHighlighter({
    themes: ["rose-pine", "rose-pine-dawn"],
    langs: [...languages],
  });
  const available = new Set(["text", ...highlighter.getLoadedLanguages()]);
  return (code: string, lang: string): string =>
    highlighter.codeToHtml(code, {
      lang: available.has(lang) ? lang : "text",
      themes: { dark: "rose-pine", light: "rose-pine-dawn" },
    });
}

export default defineConfig(async () => {
  const highlight = await createShikiHighlighter();
  return {
    plugins: [
      mdsvex({
        extensions: [".svx"],
        heading_ids: true,
        highlight: (code, { lang }) => highlight(code, lang),
      }),
      sveltekit({
        extensions: [".svelte", ".svx"],
        adapter: adapter(),
        paths: {
          relative: true,
        },
        csp: {
          mode: "hash",
          directives: {
            "default-src": ["self"],
            "script-src": ["self"],
            "style-src": ["self", "unsafe-inline"],
            "img-src": ["self", "data:"],
            "connect-src": ["self", "https://app.loops.so"],
            "font-src": ["self"],
            "base-uri": ["none"],
            "object-src": ["none"],
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.spec.ts"],
    },
  };
});
