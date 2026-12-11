import { createBaseEslintConfig } from "@buckit/config/eslint";

export default createBaseEslintConfig({
  tsconfigRootDir: import.meta.dirname,
  extraIgnores: ["src/generated/**", "prisma.config.ts", "prisma7.config.ts", "prisma/seed.ts"],
});
