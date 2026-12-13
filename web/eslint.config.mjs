import { defineConfig, globalIgnores } from "eslint/config";
import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

// Rules that used to be prose in web/visuals/AGENTS.md. Each message says why, so the lint output is the guide.
const visualsSyntax = [
  {
    selector: "CallExpression[callee.name=/^(fetch|fetchWithRetry)$/]",
    message: "Visuals read data only through the hooks in visuals/framework/data.ts (excluded pools, flood protection). Add a hook there instead.",
  },
  {
    selector: "NewExpression[callee.name=/^(EventSource|WebSocket)$/]",
    message: "Visuals never open the stream: use useTemplates() from visuals/framework/data.ts.",
  },
  {
    selector: "MemberExpression[object.name='d3'][property.name=/^(select|selectAll)$/]",
    message: "D3 for scales and shapes, React for the DOM: render SVG in JSX, no d3.select into React nodes.",
  },
  {
    selector: "MemberExpression[object.name='d3'][property.name=/^(scaleTime|scaleUtc|timeDay|timeWeek|timeMonth)$/]",
    message: "Bitcoin time: axes and ranges in heights, epochs or 'last N blocks'. Dates only in hovers.",
  },
  {
    selector: "ImportSpecifier[imported.name=/^(scaleTime|scaleUtc|timeDay|timeWeek|timeMonth)$/]",
    message: "Bitcoin time: axes and ranges in heights, epochs or 'last N blocks'. Dates only in hovers.",
  },
  {
    selector: "MemberExpression[object.name='window'][property.name=/^(innerWidth|innerHeight)$/]",
    message: "Size to the container with useElementWidth(): a visual may share a page with others.",
  },
  {
    selector: "JSXOpeningElement[name.name='svg']:not(:has(JSXAttribute[name.name='role']))",
    message: "Give the <svg> role=\"img\" and a <desc> (accessibility).",
  },
  {
    selector: "JSXElement[openingElement.name.name='svg']:not(:has(JSXElement[openingElement.name.name='desc']))",
    message: "Give the <svg> role=\"img\" and a <desc> (accessibility).",
  },
];

// Words the glossary (docs/glossary.md) rules out in user-visible copy.
const glossaryCopy = {
  selector: "JSXText[value=/\\b(canonical|winner|winning chain)\\b/i]",
  message: "Glossary (docs/glossary.md): say 'active chain' / 'the active chain's block', not 'canonical' or 'winner'.",
};

const eslintConfig = defineConfig([
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    // The react-hooks v7 compiler rules (set-state-in-effect, purity, refs) are errors. Violations that predate
    // them are listed in eslint-suppressions.json, a baseline that can only shrink: a new violation fails lint,
    // and a fixed one fails until it is pruned (npx eslint app components lib visuals --prune-suppressions).
    rules: {
      "react-hooks/set-state-in-effect": "error",
      "react-hooks/purity": "error",
      "react-hooks/refs": "error",
      "no-restricted-syntax": ["error", glossaryCopy],
    },
  },
  {
    files: ["visuals/**/*.{ts,tsx}"],
    ignores: ["visuals/framework/**", "visuals/**/__tests__/**"],
    rules: {
      "no-restricted-syntax": ["error", glossaryCopy, ...visualsSyntax],
      // Text from templates comes from pools: render it as text, never as HTML.
      "react/no-danger": "error",
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "axios", message: "Visuals read data only through visuals/framework/data.ts." },
            { name: "@/lib/DataStreamContext", message: "Use the hooks in visuals/framework/data.ts." },
          ],
          patterns: [{ group: ["@/lib/db/*", "**/app/api/*"], message: "Visuals read data only through visuals/framework/data.ts." }],
        },
      ],
    },
  },
  {
    // meta.ts is imported by the menu on every page: only the meta helper and an icon, nothing heavier.
    files: ["visuals/*/meta.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!lucide-react$|\\.\\./framework/(types|categories)$)",
              message: "meta.ts loads on every page: import only defineVisualMeta and a lucide-react icon.",
            },
          ],
        },
      ],
    },
  },
  globalIgnores([".next/**", "node_modules/**", "next-env.d.ts"]),
]);

export default eslintConfig;
