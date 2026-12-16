import js from "@eslint/js";
import nextPlugin from "@next/eslint-plugin-next";
import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    ".next/**", "out/**", "build/**", "dist/document-worker/**", "next-env.d.ts",
    // Keep the distributed Scanic bundle intact. The worker code is linted below.
    "public/document-capture/assets/scanic/1.7.1/scanic.js",
  ]),
  {
    files: ["public/document-capture/enhance-worker.js"],
    languageOptions: { globals: { self: "readonly" } },
  },
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
    ],
    plugins: { "@next/next": nextPlugin },
    settings: { next: { rootDir: "./" } },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs["core-web-vitals"].rules,
    },
  },
  {
    files: [
      "src/database/authentication.ts",
      "src/database/session-references.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.type='Identifier'][callee.name='timestamp']:not(:has(ObjectExpression.arguments > Property[key.name='withTimezone'][value.value=true]))",
          message:
            "Authentication timestamps must explicitly use { withTimezone: true }. Reapply this policy after Better Auth schema generation.",
        },
      ],
    },
  },
]);
