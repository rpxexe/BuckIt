import { createBaseEslintConfig } from "@buckit/config/eslint";
import nextVitals from "eslint-config-next/core-web-vitals";

const eslintConfig = [
  ...nextVitals,
  ...createBaseEslintConfig({
    tsconfigRootDir: import.meta.dirname,
    extraIgnores: ["next.config.ts"],
  }),
  {
    rules: {
      "no-console": "error",
    },
  },
];

export default eslintConfig;
