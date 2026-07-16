import { build, context } from "esbuild";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const srcDir = join(root, "src");
const outDir = join(root, "dist");
const watchMode = process.argv.includes("--watch");

// Service worker + UI pages can be ES modules. Content scripts run in an
// isolated world that does not support ESM import, so they must be IIFE.
const esmEntries = {
  "background/serviceWorker": "src/background/serviceWorker.ts",
  "ui/popup/popup": "src/ui/popup/popup.ts",
  "ui/options/options": "src/ui/options/options.ts",
  "ui/blockPage/block": "src/ui/blockPage/block.ts",
};

const iifeEntries = {
  "content/pageExtractor": "src/content/pageExtractor.ts",
};

const sharedOptions = {
  bundle: true,
  sourcemap: watchMode ? "inline" : false,
  minify: !watchMode,
  target: ["chrome110"],
  logLevel: "info",
  absWorkingDir: root,
};

async function copyStaticAssets() {
  const staticExtensions = new Set([".html", ".css", ".png", ".svg", ".json"]);

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
        continue;
      }
      const ext = entry.name.slice(entry.name.lastIndexOf("."));
      if (!staticExtensions.has(ext)) continue;
      const rel = relative(srcDir, abs);
      const dest = join(outDir, rel);
      await mkdir(dirname(dest), { recursive: true });
      await cp(abs, dest);
    }
  }

  await walk(srcDir);
  await cp(join(root, "manifest.json"), join(outDir, "manifest.json"));
}

async function run() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const esmBuild = {
    ...sharedOptions,
    entryPoints: Object.fromEntries(
      Object.entries(esmEntries).map(([out, input]) => [out, join(root, input)])
    ),
    format: "esm",
    splitting: false,
    outdir: outDir,
  };

  const iifeBuild = {
    ...sharedOptions,
    entryPoints: Object.fromEntries(
      Object.entries(iifeEntries).map(([out, input]) => [out, join(root, input)])
    ),
    format: "iife",
    outdir: outDir,
  };

  await copyStaticAssets();

  if (watchMode) {
    const esmCtx = await context(esmBuild);
    const iifeCtx = await context(iifeBuild);
    await Promise.all([esmCtx.watch(), iifeCtx.watch()]);
    console.log("Watching for changes. Static assets copied once at startup.");
    return;
  }

  await Promise.all([build(esmBuild), build(iifeBuild)]);
  await verifyOutputs();
  console.log("Build complete. Load the `dist` directory as an unpacked extension.");
}

async function verifyOutputs() {
  const expected = [
    "manifest.json",
    "background/serviceWorker.js",
    "content/pageExtractor.js",
    "ui/popup/popup.js",
    "ui/popup/popup.html",
    "ui/options/options.js",
    "ui/options/options.html",
    "ui/blockPage/block.js",
    "ui/blockPage/block.html",
  ];
  for (const rel of expected) {
    const abs = join(outDir, rel);
    try {
      await stat(abs);
    } catch {
      throw new Error(`Expected build output missing: ${rel}`);
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
