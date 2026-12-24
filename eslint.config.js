import js from "@eslint/js";
import hooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", ".vercel/**"] },
  js.configs.recommended,
  {
    files: ["packages/**/*.ts", "api/**/*.ts", "apps/web/src/**/*.{ts,tsx}"],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: { parserOptions: { project: ["packages/payout-core/tsconfig.json", "apps/web/tsconfig.json", "api/tsconfig.json"], tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true, ignoreVoidOperator: true }],
    },
  },
  {
    files: ["packages/*/test/**"],
    rules: { "@typescript-eslint/no-non-null-assertion": "off", "@typescript-eslint/no-confusing-void-expression": "off" },
  },
  { files: ["apps/web/src/**"], ...hooks.configs.flat.recommended },
  { files: ["*.config.ts", "apps/web/*.config.ts"], extends: [tseslint.configs.recommended] },
  { files: ["scripts/**"], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
);
