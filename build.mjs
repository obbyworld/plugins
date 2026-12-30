import { readFileSync } from "node:fs";
import { build } from "esbuild";

const { plugins } = JSON.parse(readFileSync("obby-plugins.json", "utf8"));

await Promise.all(
  plugins.map((folder) =>
    build({
      entryPoints: [`${folder}/src/plugin.ts`],
      outfile: `${folder}/dist/plugin.js`,
      bundle: true,
      format: "iife",
      target: "es2022",
      charset: "utf8",
    }),
  ),
);
