import { createBaseEslintConfig } from "./eslint.base.mjs";

export default createBaseEslintConfig({
  tsconfigRootDir: import.meta.dirname,
});
