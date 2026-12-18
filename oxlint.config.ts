import { presets } from "@effect/tsgo/oxlint-presets"
import { defineConfig } from "oxlint"

const effectTsgoRules = Object.values(presets).flatMap((preset) => Object.keys(preset.rules ?? {}))

export default defineConfig({
  extends: Object.values(presets),
  ignorePatterns: [".claude/**", "dist/**", "oxlint.config.ts", "tools/oxlint/anti-slop/**"],
  jsPlugins: [
    { name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
    { name: "anti-slop-effect", specifier: "./tools/oxlint/anti-slop/effect/index.ts" }
  ],
  rules: {
    ...Object.fromEntries(effectTsgoRules.map((rule) => [rule, "error"])),
    "effecttsgo/missing-pipeable-signature": "off",
    "effecttsgo/unstable-api-usage": "off",
    // Services expose `make` and `layer` as statics (anti-slop-effect/require-service-make-layer); they are public API.
    "effecttsgo/no-static-layer-on-service": "off",
    // A style preference for `x.pipe(f)` over `f(x)`; the codebase uses both, choosing whichever reads better.
    "effecttsgo/missed-pipeable-opportunity": "off",

    "oxc/no-accumulating-spread": "error",
    "anti-slop/max-ternary-depth": ["error", { maxDepth: 2 }],
    "anti-slop/no-array-filter-map": "error",
    "anti-slop/no-reduce-accumulator-copy": "error",
    "anti-slop/no-chained-type-assertions": "error",
    "anti-slop/no-conditional-spread": "error",
    "anti-slop/no-disabled-type-assertion-rules": "error",
    "anti-slop/no-known-value-widening": "error",
    "anti-slop/no-module-mocking": "error",
    "anti-slop/no-object-parameters": "error",
    "anti-slop/no-reflect-apply": "error",
    "anti-slop/no-reflect-get": "error",
    "anti-slop/no-reprovide-ambient-service": "error",
    "anti-slop/no-runtime-typeof": "error",
    "anti-slop/no-shape-in-symbol-names": "error",
    "anti-slop/no-unknown-parameters": "error",
    "anti-slop/no-unknown-returns": "error",
    "anti-slop/no-unknown-type-aliases": "error",
    "anti-slop/no-unsafe-dictionary-type": "error",
    "anti-slop/no-widen-then-assert": "error",
    "anti-slop/require-readable-spacing": "error",
    "anti-slop/require-safety-comment-for-type-assertion": "error",

    "anti-slop-effect/no-manual-effect-error-tag": "error",
    "anti-slop-effect/no-manual-tag-comparison": "error",
    "anti-slop-effect/no-manual-tagged-construction": "error",
    "anti-slop-effect/no-manual-tagged-type": "error",
    "anti-slop-effect/no-ordie-in-service-construction": "error",
    "anti-slop-effect/no-service-constructor-imports": "error",
    "anti-slop-effect/no-service-parameters": "error",
    "anti-slop-effect/no-test-code-in-src": "error",
    "anti-slop-effect/prefer-effect-match": "error",
    "anti-slop-effect/prefer-tagged-error-handling": "error",
    "anti-slop-effect/prefer-yield-service": "error",
    "anti-slop-effect/require-cause-when-narrowing": "error",
    "anti-slop-effect/require-operation-span": "error",
    "anti-slop-effect/require-service-make-layer": "error"
  },
  overrides: [
    {
      files: ["src/**"],
      rules: {
        // This library integrates with Effect's HttpApi, which exists only in the unstable `effect/http-api` and
        // `effect/http` modules, so its exports necessarily expose their types.
        "effecttsgo/api-stability-leak": "off"
      }
    },
    {
      files: ["e2e/**", "vitest.e2e.config.ts"],
      // Not an Effect program: the e2e drives the payment SDKs' promise-based clients (mppx, x402, viem) against the
      // example app, so the Effect rules are off; the rest still apply.
      rules: Object.fromEntries(effectTsgoRules.map((rule) => [rule, "off"]))
    },
    {
      files: ["test/**"],
      rules: {
        // Tests drive the server through its web `fetch` handler (Request in, Promise<Response> out) and implement
        // mppx methods, whose callbacks must return promises.
        "effecttsgo/async-function": "off",
        // Each test is an application entry point, so it provides its layers itself.
        "effecttsgo/strict-effect-provide": "off"
      }
    }
  ]
})
