import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

/**
 * Shared ESLint flat configuration for BuckIt TypeScript workspaces.
 */
export function createBaseEslintConfig({ tsconfigRootDir, extraIgnores = [] } = {}) {
  return tseslint.config(
    {
      ignores: [
        "dist/**",
        ".next/**",
        "coverage/**",
        "node_modules/**",
        "next-env.d.ts",
        ...extraIgnores,
      ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommendedTypeChecked,
    {
      files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
      languageOptions: {
        globals: {
          ...globals.node,
        },
        parserOptions: {
          projectService: true,
          ...(tsconfigRootDir ? { tsconfigRootDir } : {}),
        },
      },
      rules: {
        "@typescript-eslint/no-unused-vars": [
          "error",
          { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
        ],
        "@typescript-eslint/consistent-type-imports": [
          "error",
          { prefer: "type-imports", fixStyle: "inline-type-imports" },
        ],
        "@typescript-eslint/no-floating-promises": "error",
        "@typescript-eslint/no-misused-promises": "error",
        "no-console": "error",
      },
    },
    {
      files: ["**/*.mjs", "**/*.js"],
      ...tseslint.configs.disableTypeChecked,
    },
  );
}
