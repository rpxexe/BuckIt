import { createBaseEslintConfig } from "@buckit/config/eslint";

export default createBaseEslintConfig({
  tsconfigRootDir: import.meta.dirname,
});
