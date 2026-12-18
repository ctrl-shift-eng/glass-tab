#!/usr/bin/env node
/**
 * Zero-dependency CLI for @ctrl-shift-eng/cse-kit.
 *
 * Commands:
 *   cse-kit pin <targetDir> --from <distDir|tarball.tgz>
 *   cse-kit check <targetDir>
 *   cse-kit update <targetDir> --from <distDir|tarball.tgz> [--force]
 *   cse-kit rollback <targetDir> --from <distDir|tarball.tgz> [--force]
 *   cse-kit lint [paths...] [--baseline <f>] [--write-baseline] [--init] [--accept-new] [--prune-baseline] [--allowlist <f>]
 *   cse-kit standalone <page.html> [-o <out.html>]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCK_FILENAME = "cse-kit.lock.json";
const MAX_PRINTED_VIOLATIONS = 40;
const IGNORED_OS_FILES = new Set([".DS_Store", "Thumbs.db"]);

const APPROVED_FAMILIES = new Set([
  "open cherry",
  "ibm plex sans",
  "jetbrains mono",
  "excalifont",
  "jetbrainsmono nerd font",
  "virgil",
  "comic neue",
  "menlo",
  "system-ui",
  "sans-serif",
  "serif",
  "monospace",
  "cursive",
  "ui-monospace",
  "ui-sans-serif",
  "inherit",
  "initial",
  "unset",
]);

const LABEL_SELECTOR_PATTERN =
  /\.(?:cse-label|cse-tag|cse-plate-term)(?=$|[^a-z0-9_-])/i;

const PLATE_GRID_DT_SELECTOR_PATTERN =
  /\.cse-plate-grid(?![a-z0-9_-])(?:\s+|\s*>\s*)dt(?=$|[^a-z0-9_-])/i;

const CUSTOM_LABEL_SELECTOR_PATTERN =
  /\.(?:label|[a-z0-9_-]+-label)(?=$|[^a-z0-9_-])/i;

const RESOURCE_LINK_RELS = new Set([
  "stylesheet",
  "preload",
  "prefetch",
  "modulepreload",
  "preconnect",
  "dns-prefetch",
  "prerender",
  "icon",
  "shortcut",
  "apple-touch-icon",
  "apple-touch-icon-precomposed",
  "mask-icon",
  "fluid-icon",
  "manifest",
  "font",
  "subresource",
  "import",
]);

const EXEMPT_COLOR_KEYWORDS = new Set([
  "transparent",
  "currentcolor",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "none",
]);

const CSS_NAMED_COLORS = new Set([
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure",
  "beige", "bisque", "black", "blanchedalmond", "blue",
  "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse",
  "chocolate", "coral", "cornflowerblue", "cornsilk", "crimson",
  "cyan", "darkblue", "darkcyan", "darkgoldenrod", "darkgray",
  "darkgreen", "darkgrey", "darkkhaki", "darkmagenta", "darkolivegreen",
  "darkorange", "darkorchid", "darkred", "darksalmon", "darkseagreen",
  "darkslateblue", "darkslategray", "darkslategrey", "darkturquoise", "darkviolet",
  "deeppink", "deepskyblue", "dimgray", "dimgrey", "dodgerblue",
  "firebrick", "floralwhite", "forestgreen", "fuchsia", "gainsboro",
  "ghostwhite", "gold", "goldenrod", "gray", "green",
  "greenyellow", "grey", "honeydew", "hotpink", "indianred",
  "indigo", "ivory", "khaki", "lavender", "lavenderblush",
  "lawngreen", "lemonchiffon", "lightblue", "lightcoral", "lightcyan",
  "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey", "lightpink",
  "lightsalmon", "lightseagreen", "lightskyblue", "lightslategray", "lightslategrey",
  "lightsteelblue", "lightyellow", "lime", "limegreen", "linen",
  "magenta", "maroon", "mediumaquamarine", "mediumblue", "mediumorchid",
  "mediumpurple", "mediumseagreen", "mediumslateblue", "mediumspringgreen", "mediumturquoise",
  "mediumvioletred", "midnightblue", "mintcream", "mistyrose", "moccasin",
  "navajowhite", "navy", "oldlace", "olive", "olivedrab",
  "orange", "orangered", "orchid", "palegoldenrod", "palegreen",
  "paleturquoise", "palevioletred", "papayawhip", "peachpuff", "peru",
  "pink", "plum", "powderblue", "purple", "rebeccapurple",
  "red", "rosybrown", "royalblue", "saddlebrown", "salmon",
  "sandybrown", "seagreen", "seashell", "sienna", "silver",
  "skyblue", "slateblue", "slategray", "slategrey", "snow",
  "springgreen", "steelblue", "tan", "teal", "thistle",
  "tomato", "turquoise", "violet", "wheat", "white",
  "whitesmoke", "yellow", "yellowgreen",
]);

const COLOR_VALUE_PROPS = new Set([
  "color",
  "background",
  "background-color",
  "background-image",
  "border",
  "border-color",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-inline",
  "border-inline-start",
  "border-inline-end",
  "border-inline-color",
  "border-inline-start-color",
  "border-inline-end-color",
  "border-block",
  "border-block-start",
  "border-block-end",
  "border-block-color",
  "border-block-start-color",
  "border-block-end-color",
  "outline",
  "outline-color",
  "text-decoration",
  "text-decoration-color",
  "text-emphasis",
  "text-emphasis-color",
  "text-fill-color",
  "-webkit-text-fill-color",
  "text-stroke",
  "text-stroke-color",
  "-webkit-text-stroke",
  "-webkit-text-stroke-color",
  "caret-color",
  "accent-color",
  "scrollbar-color",
  "column-rule",
  "column-rule-color",
  "fill",
  "stroke",
  "stop-color",
  "flood-color",
  "lighting-color",
  "box-shadow",
  "text-shadow",
  "filter",
  "-webkit-filter",
  "initial-value",
]);

const MIME_BY_EXT = {
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".vtt": "text/vtt",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".htm": "text/html",
};

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256String(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function realOrResolved(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realBase = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

function isSameOrInside(childPath, parentPath) {
  if (childPath === parentPath) return true;
  const prefix = parentPath.endsWith(path.sep) ? parentPath : parentPath + path.sep;
  return childPath.startsWith(prefix);
}

function findRepoRoot(startPath) {
  let cur = realOrResolved(startPath);
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  if (fs.lstatSync(cur).isFile()) {
    cur = path.dirname(cur);
  }
  while (true) {
    if (fs.existsSync(path.join(cur, ".git"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function assertSafeRelativePath(rel, context = "path") {
  if (!rel || typeof rel !== "string") {
    throw new Error(`Invalid empty ${context}`);
  }
  if (rel.includes("\0") || rel.includes("\\")) {
    throw new Error(`Unsafe ${context} (backslash or NUL): ${rel}`);
  }
  if (path.isAbsolute(rel) || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) {
    throw new Error(`Unsafe absolute ${context}: ${rel}`);
  }
  const segments = rel.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`Unsafe traversal segment in ${context}: ${rel}`);
    }
  }
}

function assertNoSymlinks(rootDir, relPath) {
  const segments = relPath.split("/");
  let cur = rootDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    if (!fs.existsSync(cur)) {
      throw new Error(`Missing path in release source: ${relPath}`);
    }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink rejected in release source: ${relPath}`);
    }
  }
}

function walkFiles(rootDir, baseDir = rootDir, { rejectSymlinks = false } = {}) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  const entries = fs.readdirSync(rootDir).sort();
  for (const entry of entries) {
    if (IGNORED_OS_FILES.has(entry)) continue;
    const full = path.join(rootDir, entry);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      if (rejectSymlinks) {
        throw new Error(`Symlink rejected: ${path.relative(baseDir, full)}`);
      }
      continue;
    }
    if (stat.isDirectory()) {
      results.push(...walkFiles(full, baseDir, { rejectSymlinks }));
    } else if (stat.isFile()) {
      results.push(path.relative(baseDir, full).split(path.sep).join("/"));
    } else if (rejectSymlinks) {
      throw new Error(`Unsupported file type rejected: ${path.relative(baseDir, full)}`);
    }
  }
  return results;
}

function hashDirectory(dir, excludeSet = new Set()) {
  const rels = walkFiles(dir).filter((rel) => !excludeSet.has(rel)).sort();
  const map = {};
  for (const rel of rels) {
    const buf = fs.readFileSync(path.join(dir, rel));
    map[rel] = { sha256: sha256Buffer(buf), bytes: buf.length };
  }
  return map;
}

function verifyTarArchiveSafety(tgzPath) {
  const listOut = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  const entries = listOut.split(/\r?\n/).filter(Boolean);
  for (const rawEntry of entries) {
    const entry = rawEntry.replace(/\/+$/, "");
    if (!entry) continue;
    if (entry.includes("\\") || entry.startsWith("/") || /^[a-zA-Z]:/.test(entry)) {
      throw new Error(`Refusing archive entry with unsafe path: ${rawEntry}`);
    }
    const parts = entry.split("/");
    for (const part of parts) {
      if (part === "..") {
        throw new Error(`Refusing archive entry with path traversal: ${rawEntry}`);
      }
    }
  }

  const verboseOut = execFileSync("tar", ["-tvzf", tgzPath], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  for (const line of verboseOut.split(/\r?\n/).filter(Boolean)) {
    const typeChar = line[0];
    if (typeChar && typeChar !== "-" && typeChar !== "d") {
      throw new Error(`Refusing archive entry with non-regular/non-directory type (${typeChar}): ${line}`);
    }
    if (line.includes(" -> ") || line.includes(" link to ")) {
      throw new Error(`Refusing symlink/hardlink entry in archive: ${line}`);
    }
  }
}

function verifyTgzSidecarSha256(tgzPath) {
  const sidecarPath = `${tgzPath}.sha256`;
  if (!fs.existsSync(sidecarPath)) return;
  const st = fs.lstatSync(sidecarPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Invalid .sha256 sidecar: ${sidecarPath}`);
  }
  const raw = fs.readFileSync(sidecarPath, "utf8").trim();
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim().length > 0) || "";
  const expected = firstLine.trim().split(/\s+/)[0].toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error(`Malformed SHA-256 sidecar at ${sidecarPath}`);
  }
  const actual = sha256Buffer(fs.readFileSync(tgzPath));
  if (actual !== expected) {
    throw new Error(`Tarball SHA-256 mismatch against ${sidecarPath}: expected ${expected}, got ${actual}`);
  }
}

function resolveReleaseSource(fromPath) {
  const absFrom = path.resolve(fromPath);
  if (!fs.existsSync(absFrom)) {
    throw new Error(`Release source not found: ${absFrom}`);
  }
  const lstat = fs.lstatSync(absFrom);
  if (lstat.isSymbolicLink()) {
    throw new Error(`Refusing symlink release source: ${absFrom}`);
  }
  if (lstat.isDirectory()) {
    return { dir: fs.realpathSync(absFrom), rawSource: fs.realpathSync(absFrom), cleanup: () => {} };
  }
  if (absFrom.endsWith(".tgz") || absFrom.endsWith(".tar.gz")) {
    verifyTgzSidecarSha256(absFrom);
    verifyTarArchiveSafety(absFrom);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cse-kit-extract-"));
    try {
      execFileSync("tar", ["-xzf", absFrom, "-C", tmpDir], { stdio: "pipe" });
      walkFiles(tmpDir, tmpDir, { rejectSymlinks: true });
      let releaseDir = tmpDir;
      if (!fs.existsSync(path.join(tmpDir, "manifest.json"))) {
        const children = fs.readdirSync(tmpDir).filter((n) => !n.startsWith("."));
        if (children.length === 1) {
          const candidate = path.join(tmpDir, children[0]);
          const cst = fs.lstatSync(candidate);
          if (!cst.isSymbolicLink() && cst.isDirectory() && fs.existsSync(path.join(candidate, "manifest.json"))) {
            releaseDir = candidate;
          }
        }
      }
      return {
        dir: fs.realpathSync(releaseDir),
        rawSource: fs.realpathSync(absFrom),
        cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
      };
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
  }
  throw new Error(`Unsupported release source (expected directory or .tgz): ${absFrom}`);
}

function verifyReleaseManifest(releaseDir) {
  const realRelease = fs.realpathSync(releaseDir);
  const manifestPath = path.join(realRelease, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in release source: ${releaseDir}`);
  }
  const mst = fs.lstatSync(manifestPath);
  if (mst.isSymbolicLink() || !mst.isFile()) {
    throw new Error(`Invalid manifest.json in release source (must be a regular file): ${releaseDir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest.version || !manifest.files || typeof manifest.files !== "object") {
    throw new Error(`Invalid manifest.json in ${releaseDir}`);
  }
  for (const [rel, expected] of Object.entries(manifest.files)) {
    assertSafeRelativePath(rel, "manifest file path");
    const full = path.resolve(realRelease, rel);
    if (!isSameOrInside(full, realRelease) || full === realRelease) {
      throw new Error(`Manifest path escapes release root: ${rel}`);
    }
    assertNoSymlinks(realRelease, rel);
    const fst = fs.lstatSync(full);
    if (!fst.isFile()) {
      throw new Error(`Manifest entry is not a regular file: ${rel}`);
    }
    const actualSha = sha256Buffer(fs.readFileSync(full));
    if (actualSha !== expected.sha256) {
      throw new Error(`Release source hash mismatch for ${rel}`);
    }
  }
  return manifest;
}

function validateTargetDirSafety(targetDir, fromPath, mode = "pin") {
  const absTarget = path.resolve(targetDir);
  const realTarget = realOrResolved(absTarget);
  const realCwd = realOrResolved(process.cwd());
  const realFrom = realOrResolved(fromPath);

  if (realTarget === path.dirname(realTarget)) {
    throw new Error(`Refusing to target filesystem root: ${targetDir}`);
  }
  if (isSameOrInside(realCwd, realTarget)) {
    throw new Error(`Refusing target that is cwd or a parent of cwd: ${targetDir}`);
  }

  const repoRoots = new Set();
  const cwdRepo = findRepoRoot(realCwd);
  if (cwdRepo) repoRoots.add(cwdRepo);
  const targetRepo = findRepoRoot(realTarget);
  if (targetRepo) repoRoots.add(targetRepo);
  for (const repoRoot of repoRoots) {
    if (isSameOrInside(repoRoot, realTarget)) {
      throw new Error(`Refusing target that is a repository root or parent of one: ${targetDir}`);
    }
  }

  if (
    realTarget === realFrom ||
    isSameOrInside(realTarget, realFrom) ||
    isSameOrInside(realFrom, realTarget)
  ) {
    throw new Error(`Refusing overlapping target (${targetDir}) and release source (${fromPath})`);
  }

  if (fs.existsSync(absTarget)) {
    const tst = fs.lstatSync(absTarget);
    if (tst.isSymbolicLink() || !tst.isDirectory()) {
      throw new Error(`Refusing non-directory or symlink target: ${targetDir}`);
    }
    const entries = fs.readdirSync(absTarget).filter((e) => !IGNORED_OS_FILES.has(e));
    if (entries.length > 0 && !fs.existsSync(path.join(absTarget, LOCK_FILENAME))) {
      if (mode === "update" || mode === "rollback") {
        throw new Error(
          `Refusing ${mode} on ${targetDir}: directory is not pinned (missing ${LOCK_FILENAME}). Run \`pin\` first.`
        );
      }
      throw new Error(
        `Refusing non-empty target without ${LOCK_FILENAME}: ${targetDir}. Choose an empty/new directory or an existing pinned vendor directory.`
      );
    }
  }
}

function copyManifestFiles(releaseDir, manifest, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const filesToCopy = [...Object.keys(manifest.files).sort(), "manifest.json"];
  for (const rel of filesToCopy) {
    if (rel !== "manifest.json") {
      assertSafeRelativePath(rel, "manifest file path");
    }
    assertNoSymlinks(releaseDir, rel);
    const srcPath = path.join(releaseDir, rel);
    const dstPath = path.join(dstDir, rel);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.copyFileSync(srcPath, dstPath);
  }
}

function inspectVendorDrift(targetDir) {
  const absTarget = path.resolve(targetDir);
  const lockPath = path.join(absTarget, LOCK_FILENAME);
  if (!fs.existsSync(lockPath)) {
    return {
      ok: false,
      missingLock: true,
      error: `${targetDir} is not pinned (missing ${LOCK_FILENAME}). Run \`pin\` first.`,
      missing: [],
      changed: [],
      extra: [],
    };
  }
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      missingLock: false,
      error: `malformed ${LOCK_FILENAME} at ${lockPath}: ${err.message}`,
      missing: [],
      changed: [],
      extra: [],
    };
  }
  const expectedFiles = lock.files || {};
  const actualFiles = hashDirectory(absTarget, new Set([LOCK_FILENAME]));

  const missing = [];
  const changed = [];
  const extra = [];

  for (const [rel, meta] of Object.entries(expectedFiles)) {
    if (!actualFiles[rel]) {
      missing.push(rel);
    } else if (actualFiles[rel].sha256 !== meta.sha256) {
      changed.push(rel);
    }
  }
  for (const rel of Object.keys(actualFiles)) {
    if (!expectedFiles[rel]) {
      extra.push(rel);
    }
  }

  return {
    ok: missing.length === 0 && changed.length === 0 && extra.length === 0,
    error: null,
    name: lock.name || "@ctrl-shift-eng/cse-kit",
    version: lock.version || "unknown",
    expectedCount: Object.keys(expectedFiles).length,
    missing,
    changed,
    extra,
  };
}

function printVendorDrift(targetDir, drift) {
  if (drift.error) {
    console.error(`FAIL: ${drift.error}`);
    return;
  }
  console.error(
    `DRIFT in ${targetDir} (expected ${drift.version}): ${drift.missing.length} missing, ${drift.changed.length} changed, ${drift.extra.length} extra.`
  );
  for (const f of drift.missing.slice(0, 15)) console.error(`  missing: ${f}`);
  if (drift.missing.length > 15) console.error(`  ... and ${drift.missing.length - 15} more missing.`);
  for (const f of drift.changed.slice(0, 15)) console.error(`  changed: ${f}`);
  if (drift.changed.length > 15) console.error(`  ... and ${drift.changed.length - 15} more changed.`);
  for (const f of drift.extra.slice(0, 15)) console.error(`  extra:   ${f}`);
  if (drift.extra.length > 15) console.error(`  ... and ${drift.extra.length - 15} more extra.`);
}

function writeVendorRelease(targetDir, fromPath, mode, { force = false } = {}) {
  validateTargetDirSafety(targetDir, fromPath, mode);

  const absTarget = path.resolve(targetDir);
  const lockPath = path.join(absTarget, LOCK_FILENAME);

  // F13: update/rollback run check first and refuse local edits/extra/missing files unless --force
  if ((mode === "update" || mode === "rollback") && !force) {
    const drift = inspectVendorDrift(targetDir);
    if (!drift.ok) {
      if (drift.missingLock) {
        throw new Error(
          `Refusing ${mode} on ${targetDir}: directory is not pinned (missing ${LOCK_FILENAME}). Run \`pin\` first.`
        );
      }
      printVendorDrift(targetDir, drift);
      if (drift.error) {
        throw new Error(
          `Refusing ${mode} on ${targetDir}: ${drift.error}. Pass \`--force\` to overwrite anyway.`
        );
      }
      throw new Error(
        `Refusing ${mode} on ${targetDir}: local drift detected. Restore the pinned files (\`git checkout -- ${targetDir}\`) and delete any listed extra files, or move the edits into ctrl-shift-eng/ui, then rerun. \`--force\` overwrites local edits and deletes extra files.`
      );
    }
  }

  let prevVersion = null;
  if (fs.existsSync(lockPath)) {
    try {
      prevVersion = JSON.parse(fs.readFileSync(lockPath, "utf8")).version || null;
    } catch {
      prevVersion = null;
    }
  }

  const { dir: releaseDir, cleanup } = resolveReleaseSource(fromPath);
  const parentDir = path.dirname(absTarget);
  let stagingDir = null;
  let backupDir = null;

  try {
    // Re-check overlap against resolved extracted/directory releaseDir
    const realTarget = realOrResolved(absTarget);
    const realRelease = fs.realpathSync(releaseDir);
    if (
      realTarget === realRelease ||
      isSameOrInside(realTarget, realRelease) ||
      isSameOrInside(realRelease, realTarget)
    ) {
      throw new Error(`Refusing overlapping target (${targetDir}) and release directory (${releaseDir})`);
    }

    const manifest = verifyReleaseManifest(realRelease);

    fs.mkdirSync(parentDir, { recursive: true });
    stagingDir = fs.mkdtempSync(path.join(parentDir, ".cse-kit-stage-"));
    copyManifestFiles(realRelease, manifest, stagingDir);

    const files = hashDirectory(stagingDir, new Set([LOCK_FILENAME]));
    const lock = {
      name: manifest.name || "@ctrl-shift-eng/cse-kit",
      version: manifest.version,
      sourceCommit: manifest.sourceCommit || "unknown",
      fileCount: Object.keys(files).length,
      files,
    };
    fs.writeFileSync(path.join(stagingDir, LOCK_FILENAME), JSON.stringify(lock, null, 2) + "\n");

    if (fs.existsSync(absTarget)) {
      backupDir = path.join(
        parentDir,
        `.cse-kit-backup-${crypto.randomBytes(6).toString("hex")}`
      );
      fs.renameSync(absTarget, backupDir);
      try {
        fs.renameSync(stagingDir, absTarget);
        stagingDir = null;
      } catch (swapErr) {
        fs.renameSync(backupDir, absTarget);
        backupDir = null;
        throw swapErr;
      }
      fs.rmSync(backupDir, { recursive: true, force: true });
      backupDir = null;
    } else {
      fs.renameSync(stagingDir, absTarget);
      stagingDir = null;
    }

    if (mode === "pin") {
      console.log(`Pinned ${lock.name}@${lock.version} into ${targetDir} (${lock.fileCount} files).`);
    } else if (mode === "update") {
      console.log(
        `Updated ${targetDir}: ${prevVersion || "unpinned"} -> ${lock.version} (${lock.fileCount} files). Run your project tests next.`
      );
    } else if (mode === "rollback") {
      console.log(
        `Rolled back ${targetDir}: ${prevVersion || "unpinned"} -> ${lock.version} (${lock.fileCount} files). Note: git revert of the vendor commit also rolls back cleanly.`
      );
    }
  } finally {
    if (stagingDir && fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    if (backupDir && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    cleanup();
  }
}

function checkVendorDir(targetDir) {
  const drift = inspectVendorDrift(targetDir);
  if (drift.ok) {
    console.log(
      `OK: ${targetDir} matches ${drift.name}@${drift.version} (${drift.expectedCount} files verified).`
    );
    return 0;
  }
  printVendorDrift(targetDir, drift);
  return 1;
}

/* ── Brand Linter ──────────────────────────────────────────────────────── */

function normalizeHex(hex) {
  const h = hex.trim().toUpperCase();
  if (h.length === 4) {
    return `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
  }
  if (h.length === 5) {
    return `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}${h[4]}${h[4]}`;
  }
  return h;
}

function getPackageVersionIfPresent() {
  const pkgPath = path.resolve(__dirname, "../package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || null;
  } catch {
    return null;
  }
}

function loadApprovedColors(extraAllowlistPath) {
  const approved = new Set();
  const pkgVersion = getPackageVersionIfPresent();
  const candidates = [
    path.resolve(__dirname, "../tokens.json"),
    ...(pkgVersion ? [path.resolve(__dirname, "../dist", `cse-kit-${pkgVersion}`, "tokens.json")] : []),
    path.resolve(__dirname, "../source/tokens/tokens.json"),
  ];
  let loadedTokens = null;
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      loadedTokens = JSON.parse(fs.readFileSync(cand, "utf8"));
      break;
    }
  }
  if (loadedTokens && loadedTokens.color) {
    for (const token of loadedTokens.color.tokens || []) {
      for (const theme of ["light", "dark"]) {
        const val = token.value && token.value[theme];
        if (typeof val === "string" && val.startsWith("#")) {
          approved.add(normalizeHex(val));
        }
      }
    }
  }

  const allowedFiles = new Set();
  const allowlistCandidates = extraAllowlistPath
    ? [path.resolve(extraAllowlistPath)]
    : [path.resolve(process.cwd(), ".cse-lint-allowlist.json")];
  for (const p of allowlistCandidates) {
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, "utf8"));
      for (const c of data.colors || []) {
        if (typeof c === "string" && c.startsWith("#")) approved.add(normalizeHex(c));
      }
      for (const f of data.files || []) {
        allowedFiles.add(f.replace(/\\/g, "/"));
      }
    }
  }
  return { approvedColors: approved, allowedColorFiles: allowedFiles };
}

function loadIgnorePatterns(cwd) {
  const ignoreFile = path.join(cwd, ".cse-lint-ignore");
  if (!fs.existsSync(ignoreFile)) return [];
  return fs
    .readFileSync(ignoreFile, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

function matchesIgnore(relPath, patterns) {
  const norm = relPath.replace(/\\/g, "/");
  for (const pat of patterns) {
    const clean = pat.replace(/\/$/, "");
    if (norm === clean || norm.startsWith(`${clean}/`) || norm.includes(`/${clean}/`)) {
      return true;
    }
    if (pat.includes("*")) {
      const regexStr = "^" + pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
      if (new RegExp(regexStr).test(norm)) return true;
    }
  }
  return false;
}

const LINT_EXTS = new Set([".css", ".html", ".htm", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".svg"]);

function collectLintFiles(inputPaths, cwd, ignorePatterns) {
  const targets = inputPaths.length > 0 ? inputPaths : ["."];
  const collected = [];
  const visitedDirs = new Set();
  const skipDirs = new Set(["node_modules", ".git", ".verify"]);

  function walk(absPath, explicitRoot) {
    let lstat;
    try {
      lstat = fs.lstatSync(absPath);
    } catch {
      if (explicitRoot) {
        throw new Error(`Lint path does not exist: ${absPath}`);
      }
      return;
    }

    const rel = path.relative(cwd, absPath).split(path.sep).join("/");
    if (!explicitRoot && matchesIgnore(rel, ignorePatterns)) return;

    let stat = lstat;
    if (lstat.isSymbolicLink()) {
      let targetStat;
      try {
        targetStat = fs.statSync(absPath);
      } catch {
        // Dangling symlink: skip during directory walk, fail only if passed explicitly
        if (explicitRoot) {
          throw new Error(`Lint path does not exist: ${absPath}`);
        }
        return;
      }
      if (targetStat.isDirectory() && !explicitRoot) {
        const base = path.basename(absPath);
        if (
          skipDirs.has(base) ||
          base === "dist" ||
          rel === "vendor/cse-kit" ||
          rel.endsWith("/vendor/cse-kit")
        ) {
          return;
        }
        const displayRel = rel || base;
        console.error(
          `cse-kit lint: skipped symlinked directory ${displayRel} (lint its real path directly)`
        );
        return;
      }
      stat = targetStat;
    }

    if (stat.isDirectory()) {
      const base = path.basename(absPath);
      if (!explicitRoot) {
        if (skipDirs.has(base)) return;
        if (base === "dist") return;
        if (rel === "vendor/cse-kit" || rel.endsWith("/vendor/cse-kit")) return;
      }

      let realDir;
      try {
        realDir = fs.realpathSync(absPath);
      } catch {
        return;
      }
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);

      for (const entry of fs.readdirSync(absPath).sort()) {
        if (IGNORED_OS_FILES.has(entry)) continue;
        walk(path.join(absPath, entry), false);
      }
      return;
    }

    if (stat.isFile()) {
      const name = path.basename(absPath);
      if (name.endsWith(".min.js") || name.endsWith(".min.css") || name.endsWith(".bundle.js")) {
        return;
      }
      if (!LINT_EXTS.has(path.extname(name).toLowerCase())) return;
      if (matchesIgnore(rel, ignorePatterns)) return;
      collected.push({ absPath, relPath: rel || name });
    }
  }

  for (const p of targets) {
    walk(path.resolve(cwd, p), true);
  }
  return collected;
}

function stripBlockCommentsPreserveLines(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

function findLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function makeViolation(rule, file, line, snippet, message) {
  const normalized = snippet.trim().replace(/\s+/g, " ");
  return {
    rule,
    file,
    line,
    message,
    fingerprint: sha256String(`${rule}|${file}|${normalized}`).slice(0, 16),
  };
}

function parseSingleDeclaration(raw, segStartLine) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Find first ':' outside quotes/parens
  let q = null;
  let p = 0;
  let colonIdx = -1;
  for (let k = 0; k < raw.length; k += 1) {
    const ch = raw[k];
    if (q) {
      if (ch === "\\" && k + 1 < raw.length) {
        k += 1;
        continue;
      }
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
    } else if (ch === "(") {
      p += 1;
    } else if (ch === ")" && p > 0) {
      p -= 1;
    } else if (ch === ":" && p === 0) {
      colonIdx = k;
      break;
    }
  }
  if (colonIdx === -1) return null;
  const leadingWs = raw.match(/^\s*/)[0];
  const leadingNewlines = (leadingWs.match(/\n/g) || []).length;
  const prop = raw.slice(0, colonIdx).trim().toLowerCase();
  const value = raw.slice(colonIdx + 1).trim();
  if (!prop || !/^[a-z0-9_-]+$/i.test(prop)) return null;
  return {
    prop,
    value,
    raw: trimmed,
    lineNo: segStartLine + leadingNewlines,
  };
}

function parseDeclarations(body, baseLine) {
  const decls = [];
  let inQuote = null;
  let parenDepth = 0;
  let segStart = 0;
  let line = baseLine;
  let segStartLine = baseLine;

  function flush(endIdx) {
    const parsed = parseSingleDeclaration(body.slice(segStart, endIdx), segStartLine);
    if (parsed) decls.push(parsed);
  }

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "\n") line += 1;
    if (inQuote) {
      if (ch === "\\" && i + 1 < body.length) {
        if (body[i + 1] === "\n") line += 1;
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === ";" && parenDepth === 0) {
      flush(i);
      segStart = i + 1;
      segStartLine = line;
    }
  }
  flush(body.length);
  return decls;
}

function combineNestedSelector(parentSelector, childSelector) {
  const cleanChild = childSelector.replace(/\s+/g, " ").trim();
  if (!parentSelector) return cleanChild;
  const parents = parentSelector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const children = cleanChild
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const p of parents) {
    for (const c of children) {
      if (c.includes("&")) {
        out.push(c.replace(/&/g, p));
      } else {
        out.push(`${p} ${c}`);
      }
    }
  }
  return out.join(", ");
}

function parseCssNodes(cssText, lineOffset = 0) {
  const cleaned = stripBlockCommentsPreserveLines(cssText);
  const nodes = [];

  function walkRange(start, end, startLine, ctx) {
    let i = start;
    let line = startLine;
    let stmtStart = start;
    let stmtStartLine = startLine;
    let inQuote = null;
    let parenDepth = 0;
    const directDecls = [];

    function flushDirectDecl(endIdx) {
      if (!ctx.acceptsDeclarations) return;
      const raw = cleaned.slice(stmtStart, endIdx);
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("@")) return;
      const parsed = parseSingleDeclaration(raw, stmtStartLine);
      if (parsed) directDecls.push(parsed);
    }

    while (i < end) {
      const ch = cleaned[i];
      if (ch === "\n") line += 1;
      if (inQuote) {
        if (ch === "\\" && i + 1 < end) {
          if (cleaned[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (ch === inQuote) inQuote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        i += 1;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === ";" && parenDepth === 0) {
        const raw = cleaned.slice(stmtStart, i);
        const stmt = raw.trim();
        if (stmt.startsWith("@")) {
          const leading = raw.match(/^\s*/)[0];
          const leadingNl = (leading.match(/\n/g) || []).length;
          nodes.push({ kind: "at-stmt", text: `${stmt};`, lineNo: stmtStartLine + leadingNl });
        } else {
          flushDirectDecl(i);
        }
        i += 1;
        stmtStart = i;
        stmtStartLine = line;
        continue;
      }
      if (ch === "{" && parenDepth === 0) {
        const headerRaw = cleaned.slice(stmtStart, i);
        const header = headerRaw.trim();
        const leadingNl = (headerRaw.match(/^\s*/)[0].match(/\n/g) || []).length;
        const headerLine = stmtStartLine + leadingNl;
        const bodyStart = i + 1;
        const bodyStartLine = line;

        let depth = 1;
        let j = i + 1;
        let jLine = line;
        let bQuote = null;
        while (j < end && depth > 0) {
          const c = cleaned[j];
          if (c === "\n") jLine += 1;
          if (bQuote) {
            if (c === "\\" && j + 1 < end) {
              if (cleaned[j + 1] === "\n") jLine += 1;
              j += 2;
              continue;
            }
            if (c === bQuote) bQuote = null;
          } else if (c === '"' || c === "'") {
            bQuote = c;
          } else if (c === "{") {
            depth += 1;
          } else if (c === "}") {
            depth -= 1;
          }
          j += 1;
        }
        const bodyEnd = depth === 0 ? j - 1 : j;

        if (/^@font-face\b/i.test(header)) {
          const body = cleaned.slice(bodyStart, bodyEnd);
          nodes.push({
            kind: "font-face",
            selector: "@font-face",
            lineNo: headerLine,
            declarations: parseDeclarations(body, bodyStartLine),
            rawBody: body,
          });
        } else if (/^@(?:-[a-z]+-)?keyframes\b/i.test(header)) {
          walkRange(bodyStart, bodyEnd, bodyStartLine, {
            kind: "keyframes",
            parentSelector: null,
            acceptsDeclarations: false,
          });
        } else if (header.startsWith("@")) {
          // Recurse into known and unknown at-rule blocks (@media, @supports, @layer,
          // @container, @document, @scope, @starting-style, @property, @page, margin boxes, etc.)
          const atDecls = walkRange(bodyStart, bodyEnd, bodyStartLine, {
            kind: "at-rule",
            parentSelector: ctx.parentSelector,
            acceptsDeclarations: true,
          });
          if (atDecls.length > 0) {
            nodes.push({
              kind: ctx.parentSelector ? "rule" : "at-rule",
              selector: ctx.parentSelector || header.replace(/\s+/g, " "),
              lineNo: headerLine,
              declarations: atDecls,
              rawBody: cleaned.slice(bodyStart, bodyEnd),
            });
          }
        } else if (header) {
          const effectiveSelector = combineNestedSelector(ctx.parentSelector, header);
          const ruleNode = {
            kind: "rule",
            selector: effectiveSelector,
            lineNo: headerLine,
            declarations: [],
            rawBody: cleaned.slice(bodyStart, bodyEnd),
          };
          nodes.push(ruleNode);
          ruleNode.declarations = walkRange(bodyStart, bodyEnd, bodyStartLine, {
            kind: "rule",
            parentSelector: effectiveSelector,
            acceptsDeclarations: true,
          });
        }

        i = j;
        line = jLine;
        stmtStart = i;
        stmtStartLine = line;
        continue;
      }
      i += 1;
    }

    flushDirectDecl(end);
    return directDecls;
  }

  walkRange(0, cleaned.length, lineOffset + 1, {
    kind: "stylesheet",
    parentSelector: null,
    acceptsDeclarations: false,
  });
  return nodes;
}

function hasRemoteUrlInCssValue(val) {
  if (/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(val)) return true;
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi;
  let m;
  while ((m = urlRe.exec(val)) !== null) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (/^(?:https?:|\/\/)/i.test(raw)) return true;
  }
  return false;
}

function hasRemoteImport(atStmt) {
  if (!/^@import\b/i.test(atStmt)) return false;
  if (/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(atStmt)) return true;
  if (hasRemoteUrlInCssValue(atStmt)) return true;
  if (/^@import\s+["'](?:https?:|\/\/)/i.test(atStmt)) return true;
  return false;
}

function parseFontSizePx(val) {
  const clean = String(val).replace(/!important/i, "").trim().toLowerCase();
  const pxM = /^(\d+(?:\.\d+)?)px$/.exec(clean);
  if (pxM) return parseFloat(pxM[1]);
  const remM = /^(\d+(?:\.\d+)?)r?em$/.exec(clean);
  if (remM) return parseFloat(remM[1]) * 16;
  const ptM = /^(\d+(?:\.\d+)?)pt$/.exec(clean);
  if (ptM) return (parseFloat(ptM[1]) * 4) / 3;
  return null;
}

function normalizeFocusBaseSelector(sel) {
  return sel
    .replace(/:focus-visible\b/gi, "")
    .replace(/:focus-within\b/gi, "")
    .replace(/:focus\b/gi, "")
    .replace(/:active\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isReplacementOutlineDecl(decl) {
  if (decl.prop === "outline") {
    return (
      /\b[1-9]\d*(?:\.\d+)?px\s+solid\b/i.test(decl.value) ||
      /var\(--cse-focus\)/i.test(decl.value)
    );
  }
  if (decl.prop === "outline-color" && /var\(--cse-focus\)/i.test(decl.value)) {
    return true;
  }
  return false;
}

function isOutlineSuppressionDecl(decl) {
  const cleanVal = decl.value.replace(/!important/i, "").trim().toLowerCase();
  if (decl.prop === "outline") {
    return /^(?:none|0(?:px|em|rem|pt|%)?)$/.test(cleanVal);
  }
  if (decl.prop === "outline-style") {
    return cleanVal === "none";
  }
  if (decl.prop === "outline-width") {
    return /^0(?:px|em|rem|pt|%)?$/.test(cleanVal);
  }
  return false;
}

function stripQuotedStrings(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipCssString(text, i);
      out += " ";
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function splitTopLevelCommas(expr) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === '"' || ch === "'") {
      i = skipCssString(expr, i);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(expr.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(expr.slice(start));
  return parts;
}

function stripSafeVarCalls(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipCssString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (
      (ch === "v" || ch === "V") &&
      (i === 0 || !/[a-z0-9_-]/i.test(text[i - 1])) &&
      /^var\s*\(/i.test(text.slice(i, i + 8))
    ) {
      const openIdx = text.indexOf("(", i);
      const closeIdx = findMatchingParen(text, openIdx);
      if (closeIdx !== -1) {
        const inner = text.slice(openIdx + 1, closeIdx);
        const args = splitTopLevelCommas(inner);
        if (args.length > 1) {
          // Keep fallback expression so raw fallback colours are still checked
          out += " " + stripSafeVarCalls(args.slice(1).join(",")) + " ";
        } else {
          out += " ";
        }
        i = closeIdx + 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isValidColorMixTokenArg(rawArg) {
  const cleaned = rawArg.replace(/\b\d+(?:\.\d+)?%/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return false;
  if (/^(?:transparent|currentcolor)$/i.test(cleaned)) {
    return true;
  }
  if (/^var\(\s*--cse-[a-z0-9-]+\s*\)$/i.test(cleaned)) {
    return true;
  }
  if (/^color-mix\s*\(/i.test(cleaned)) {
    const openIdx = cleaned.indexOf("(");
    const closeIdx = findMatchingParen(cleaned, openIdx);
    if (closeIdx === cleaned.length - 1) {
      return isValidColorMixInner(cleaned.slice(openIdx + 1, closeIdx));
    }
  }
  return false;
}

function isValidColorMixInner(inner) {
  const args = splitTopLevelCommas(inner).map((a) => a.trim());
  if (args.length < 3) return false;
  if (!/^in\s+/i.test(args[0])) return false;
  for (let idx = 1; idx < args.length; idx += 1) {
    if (!isValidColorMixTokenArg(args[idx])) {
      return false;
    }
  }
  return true;
}

function checkAndStripColorMix(text, relPath, lineNo, snippet, violations) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipCssString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (
      (ch === "c" || ch === "C") &&
      (i === 0 || !/[a-z0-9_-]/i.test(text[i - 1])) &&
      /^color-mix\s*\(/i.test(text.slice(i, i + 16))
    ) {
      const openIdx = text.indexOf("(", i);
      const closeIdx = findMatchingParen(text, openIdx);
      if (closeIdx === -1) {
        violations.push(
          makeViolation("cse/token-color", relPath, lineNo, snippet, "Malformed color-mix() colour expression; use --cse-* colour tokens.")
        );
        return out;
      }
      const inner = text.slice(openIdx + 1, closeIdx);
      if (!isValidColorMixInner(inner)) {
        violations.push(
          makeViolation(
            "cse/token-color",
            relPath,
            lineNo,
            snippet,
            "color-mix() must only mix var(--cse-*) colour tokens, transparent, or currentColor."
          )
        );
      }
      out += " ";
      i = closeIdx + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function checkColorValue(val, relPath, lineNo, snippet, approvedColors, violations, { checkNamedColors = true } = {}) {
  const withoutUrls = val.replace(/url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi, "url(omitted)");
  const afterColorMix = checkAndStripColorMix(withoutUrls, relPath, lineNo, snippet, violations);
  const withoutQuoted = stripQuotedStrings(afterColorMix);

  const hexMatches = withoutQuoted.matchAll(/#([0-9a-fA-F]{3,8})\b/g);
  for (const hm of hexMatches) {
    const token = `#${hm[1]}`;
    if (![4, 5, 7, 9].includes(token.length)) continue;
    const norm = normalizeHex(token);
    if (!approvedColors.has(norm)) {
      violations.push(
        makeViolation("cse/token-color", relPath, lineNo, snippet, `Colour ${token} is not in CSE tokens.json.`)
      );
    }
  }
  const fnMatch = /(?<![a-z0-9_-])(rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\s*\(/i.exec(withoutQuoted);
  if (fnMatch) {
    violations.push(
      makeViolation(
        "cse/token-color",
        relPath,
        lineNo,
        snippet,
        `Raw ${fnMatch[1].toLowerCase()}() colour found; use a --cse-* colour token.`
      )
    );
  }
  if (checkNamedColors) {
    const bareTokens = stripSafeVarCalls(withoutQuoted);
    const wordRe = /(?<![a-z0-9_-])([a-z]+)(?![a-z0-9_(-])/gi;
    let wm;
    while ((wm = wordRe.exec(bareTokens)) !== null) {
      const lower = wm[1].toLowerCase();
      if (EXEMPT_COLOR_KEYWORDS.has(lower)) continue;
      if (CSS_NAMED_COLORS.has(lower)) {
        violations.push(
          makeViolation(
            "cse/token-color",
            relPath,
            lineNo,
            snippet,
            `Named colour "${wm[1]}" is forbidden; use a --cse-* colour token.`
          )
        );
      }
    }
  }
}

function hasNonZeroLetterSpacing(decls) {
  return decls.some((d) => {
    if (d.prop !== "letter-spacing") return false;
    const clean = d.value.replace(/!important/i, "").trim().toLowerCase();
    if (!clean || clean === "normal" || clean === "inherit" || clean === "initial" || clean === "unset") {
      return false;
    }
    if (/^-?0(?:\.0+)?(?:px|em|rem|ch|%|pt)?$/.test(clean)) return false;
    return true;
  });
}

function splitTopLevelSelectorList(selector) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let inQuote = null;
  let start = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const seg = selector.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = selector.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function extractSubjectCompoundSelector(complexSelector) {
  const s = complexSelector.trim();
  let parenDepth = 0;
  let bracketDepth = 0;
  let inQuote = null;
  let lastCombinatorEnd = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && /[\s>+~]/.test(ch)) {
      lastCombinatorEnd = i + 1;
    }
  }
  return s.slice(lastCombinatorEnd).trim();
}

function stripSelectorBracketsAndParens(compoundSelector) {
  let out = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let inQuote = null;
  for (let i = 0; i < compoundSelector.length; i += 1) {
    const ch = compoundSelector[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < compoundSelector.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0) {
      out += ch;
    }
  }
  return out;
}

function isAllowedUppercaseRule(selector, decls) {
  if (!selector) return false;
  const parts = splitTopLevelSelectorList(selector);
  if (parts.length === 0) return false;
  const hasTracking = hasNonZeroLetterSpacing(decls);
  return parts.every((part) => {
    const rawSubject = extractSubjectCompoundSelector(part);
    const subject = stripSelectorBracketsAndParens(rawSubject);
    if (!subject) return false;
    if (LABEL_SELECTOR_PATTERN.test(subject)) return true;
    if (/^dt(?=$|[^a-z0-9_-])/i.test(subject) && PLATE_GRID_DT_SELECTOR_PATTERN.test(part)) {
      const beforeSubject = part.slice(0, part.length - rawSubject.length).trim();
      const prevSubject = stripSelectorBracketsAndParens(
        extractSubjectCompoundSelector(beforeSubject.replace(/[>+~]\s*$/, "").trim())
      );
      if (/\.cse-plate-grid(?=$|[^a-z0-9_-])/i.test(prevSubject)) return true;
    }
    if (hasTracking && CUSTOM_LABEL_SELECTOR_PATTERN.test(subject)) return true;
    return false;
  });
}

function checkFontFamilyValue(val, relPath, lineNo, snippet, violations) {
  const clean = val.replace(/!important/i, "").trim();
  if (!clean || clean.startsWith("var(")) return;
  const families = clean.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "").toLowerCase());
  const bad = families.filter((f) => f && !APPROVED_FAMILIES.has(f));
  if (bad.length > 0) {
    violations.push(
      makeViolation(
        "cse/approved-font-family",
        relPath,
        lineNo,
        snippet,
        `Unapproved font-family: ${bad.join(", ")}.`
      )
    );
  }
}

function collectFocusVisibleBases(nodes) {
  const bases = new Set();
  for (const node of nodes) {
    if (node.kind !== "rule") continue;
    const hasRing = node.declarations.some(isReplacementOutlineDecl);
    if (!hasRing) continue;
    for (const part of node.selector.split(",")) {
      if (/:focus-visible\b/i.test(part)) {
        bases.add(normalizeFocusBaseSelector(part));
      }
    }
  }
  return bases;
}

function lintCssNodes(nodes, relPath, approvedColors, skipColors, violations, sharedFocusBases = null) {
  const focusBases = sharedFocusBases || collectFocusVisibleBases(nodes);

  for (const node of nodes) {
    if (node.kind === "at-stmt") {
      if (hasRemoteImport(node.text)) {
        violations.push(
          makeViolation("cse/no-remote-font", relPath, node.lineNo, node.text, "Remote font or CSS CDN import is forbidden.")
        );
      }
      continue;
    }

    const decls = node.declarations || [];
    const hasOpenCherry = decls.some(
      (d) =>
        (d.prop === "font-family" && /(?:open cherry|var\(--cse-font-display\))/i.test(d.value)) ||
        (d.prop === "font" && /(?:open cherry|var\(--cse-font-display\))/i.test(d.value))
    );
    const hasLocalFocusRing = decls.some(isReplacementOutlineDecl);

    for (const d of decls) {
      const cleanVal = d.value.replace(/!important/i, "").trim();
      const lowerVal = cleanVal.toLowerCase();

      // 1. Remote font / asset URLs
      if (hasRemoteUrlInCssValue(cleanVal)) {
        violations.push(
          makeViolation("cse/no-remote-font", relPath, d.lineNo, d.raw, "Remote font or external URL is forbidden.")
        );
      }

      // 2. Box shadow
      if (d.prop === "box-shadow") {
        if (!["none", "inherit", "initial", "unset"].includes(lowerVal)) {
          violations.push(
            makeViolation("cse/no-box-shadow", relPath, d.lineNo, d.raw, `Disallowed box-shadow (${cleanVal}); use solid borders.`)
          );
        }
      }

      // 3. Text shadow
      if (d.prop === "text-shadow") {
        if (!["none", "inherit", "initial", "unset"].includes(lowerVal)) {
          violations.push(
            makeViolation("cse/no-text-shadow", relPath, d.lineNo, d.raw, `Disallowed text-shadow (${cleanVal}).`)
          );
        }
      }

      // 4. Filter drop-shadow
      if ((d.prop === "filter" || d.prop === "-webkit-filter") && /\bdrop-shadow\s*\(/i.test(cleanVal)) {
        violations.push(
          makeViolation("cse/no-drop-shadow", relPath, d.lineNo, d.raw, "Disallowed filter: drop-shadow(); use solid borders.")
        );
      }

      // 5. CSS gradients
      if (/(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(/i.test(cleanVal)) {
        violations.push(
          makeViolation("cse/no-gradient", relPath, d.lineNo, d.raw, "CSS gradients are forbidden in CSE surfaces.")
        );
      }

      // 6. Unapproved colours (declaration values ONLY — never selectors)
      if (!skipColors) {
        const checkNamed = COLOR_VALUE_PROPS.has(d.prop) || d.prop.startsWith("--");
        checkColorValue(cleanVal, relPath, d.lineNo, d.raw, approvedColors, violations, {
          checkNamedColors: checkNamed,
        });
      }

      // 7. Font-family
      if (d.prop === "font-family") {
        checkFontFamilyValue(cleanVal, relPath, d.lineNo, d.raw, violations);
      }
      if (d.prop === "font") {
        // Shorthand font: check size if Open Cherry is referenced
        if (/(?:open cherry|var\(--cse-font-display\))/i.test(cleanVal)) {
          const sizeToken = cleanVal.match(/\b(\d+(?:\.\d+)?(?:px|rem|em|pt))\b/i);
          if (sizeToken) {
            const px = parseFontSizePx(sizeToken[1]);
            if (px !== null && px < 16) {
              violations.push(
                makeViolation(
                  "cse/open-cherry-min-size",
                  relPath,
                  d.lineNo,
                  d.raw,
                  `Open Cherry must be >= 16px (found ${sizeToken[1]}).`
                )
              );
            }
          }
        }
      }

      // 8. Open Cherry minimum size >= 16px
      if (d.prop === "font-size" && hasOpenCherry) {
        const px = parseFontSizePx(cleanVal);
        if (px !== null && px < 16) {
          violations.push(
            makeViolation(
              "cse/open-cherry-min-size",
              relPath,
              d.lineNo,
              d.raw,
              `Open Cherry must be >= 16px (found ${cleanVal}).`
            )
          );
        }
      }

      // 9. text-transform: uppercase outside .cse-label rules (or .label / *-label with letter-spacing)
      if ((node.kind === "rule" || node.kind === "at-rule") && d.prop === "text-transform" && lowerVal === "uppercase") {
        if (!isAllowedUppercaseRule(node.selector, decls)) {
          violations.push(
            makeViolation(
              "cse/no-uppercase",
              relPath,
              d.lineNo,
              d.raw,
              `text-transform: uppercase outside .cse-label style (${node.selector || "unknown selector"}); use .cse-label or a .label/*-label rule with letter-spacing.`
            )
          );
        }
      }

      // 10. outline: none / 0 / 0px without replacement focus ring
      if (node.kind === "rule" && isOutlineSuppressionDecl(d) && !hasLocalFocusRing) {
        const selParts = node.selector
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const allCoveredByFocusVisible =
          selParts.length > 0 &&
          selParts.every((part) => {
            if (/:focus-visible\b/i.test(part)) return false;
            return focusBases.has(normalizeFocusBaseSelector(part));
          });
        if (!allCoveredByFocusVisible) {
          violations.push(
            makeViolation(
              "cse/no-outline-suppression",
              relPath,
              d.lineNo,
              d.raw,
              "outline: none/0 without a replacement --cse-focus ring."
            )
          );
        }
      }
    }
  }
}

function lintCssBlock(cssText, lineOffset, relPath, approvedColors, skipColors, violations, sharedFocusBases = null) {
  const nodes = parseCssNodes(cssText, lineOffset);
  lintCssNodes(nodes, relPath, approvedColors, skipColors, violations, sharedFocusBases);
}

function lintSvgColorAttributes(text, lineOffset, relPath, approvedColors, skipColors, violations) {
  if (skipColors) return;
  const attrRe = /\b(fill|stroke|stop-color|flood-color|lighting-color|stopColor)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = attrRe.exec(text)) !== null) {
    const val = (m[2] ?? m[3] ?? "").trim();
    if (!val) continue;
    const low = val.toLowerCase();
    if (EXEMPT_COLOR_KEYWORDS.has(low) || low.startsWith("url(#")) {
      continue;
    }
    const lineNo = lineOffset + findLineNumber(text, m.index);
    checkColorValue(val, relPath, lineNo, m[0], approvedColors, violations);
  }
}

function isResourceLoadingLinkTag(tag) {
  if (/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(tag)) return true;
  const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
  const asMatch = /\bas\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
  const asVal = asMatch ? (asMatch[1] ?? asMatch[2] ?? asMatch[3] ?? "").trim().toLowerCase() : "";
  if (asVal && ["font", "style", "script", "image", "fetch", "audio", "video"].includes(asVal)) {
    return true;
  }
  if (!relMatch) {
    return !/\bitemprop\s*=/i.test(tag);
  }
  const relRaw = (relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? "").trim().toLowerCase();
  const tokens = relRaw.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.some(
    (tok) =>
      RESOURCE_LINK_RELS.has(tok) ||
      tok.includes("font") ||
      tok.includes("icon") ||
      tok.includes("style")
  );
}

function lintHtmlLinksAndInlineStyles(text, lineOffset, relPath, approvedColors, skipColors, violations) {
  const linkRe = /<link\b[^>]*>/gi;
  let m;
  while ((m = linkRe.exec(text)) !== null) {
    const tag = m[0];
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const hrefVal = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "").trim() : "";
    const isRemote =
      /fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(tag) ||
      /^(?:https?:|\/\/)/i.test(hrefVal);
    if (isRemote && isResourceLoadingLinkTag(tag)) {
      violations.push(
        makeViolation(
          "cse/no-remote-font",
          relPath,
          lineOffset + findLineNumber(text, m.index),
          tag,
          `Remote <link> href (${hrefVal || "external"}) is forbidden.`
        )
      );
    }
  }

  const inlineStyleRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  while ((m = inlineStyleRe.exec(text)) !== null) {
    const styleBody = m[1] ?? m[2] ?? "";
    const lOff = lineOffset + findLineNumber(text, m.index) - 1;
    lintCssBlock(`.inline-attr { ${styleBody} }`, lOff, relPath, approvedColors, skipColors, violations);
  }
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const REGEX_PREFIX_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "&",
  "|",
  "?",
  "~",
  "^",
  "<",
  ">",
  "+",
  "-",
  "*",
  "%",
]);

function tryScanJsRegexLiteral(jsText, startIdx) {
  let j = startIdx + 1;
  let inCharClass = false;
  while (j < jsText.length) {
    const c = jsText[j];
    if (c === "\n" || c === "\r") return -1;
    if (c === "\\" && j + 1 < jsText.length) {
      if (jsText[j + 1] === "\n" || jsText[j + 1] === "\r") return -1;
      j += 2;
      continue;
    }
    if (inCharClass) {
      if (c === "]") inCharClass = false;
      j += 1;
      continue;
    }
    if (c === "[") {
      inCharClass = true;
      j += 1;
      continue;
    }
    if (c === "/") {
      j += 1;
      while (j < jsText.length && /[a-zA-Z]/.test(jsText[j])) j += 1;
      return j;
    }
    j += 1;
  }
  return -1;
}

function decodeJsQuotedString(raw) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "\n") {
        out += "\n";
      } else if (next === "n" || next === "r" || next === "t") {
        out += " ";
      } else if (next === '"' || next === "'" || next === "\\" || next === "/") {
        out += next;
      } else {
        out += ch + next;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractJsStrings(jsText) {
  const results = [];
  let i = 0;
  let canStartRegex = true;

  while (i < jsText.length) {
    const ch = jsText[i];
    const next = jsText[i + 1];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Comments
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < jsText.length && jsText[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < jsText.length && !(jsText[i] === "*" && jsText[i + 1] === "/")) i += 1;
      i = Math.min(jsText.length, i + 2);
      continue;
    }

    // F8: regex literal after =, (, ,, return, etc. so quotes inside /.../ never derail scanning
    if (ch === "/" && canStartRegex) {
      const regexEnd = tryScanJsRegexLiteral(jsText, i);
      if (regexEnd !== -1) {
        i = regexEnd;
        canStartRegex = false;
        continue;
      }
      i += 1;
      canStartRegex = true;
      continue;
    }

    // Single- or double-quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startIndex = i;
      const contentStart = i + 1;
      let j = contentStart;
      while (j < jsText.length) {
        const c = jsText[j];
        if (c === "\\" && j + 1 < jsText.length) {
          j += 2;
          continue;
        }
        if (c === quote) {
          const raw = jsText.slice(contentStart, j);
          const decoded = decodeJsQuotedString(raw);
          results.push({
            kind: quote === "'" ? "single" : "double",
            raw: decoded,
            sanitized: decoded,
            lineOffset: findLineNumber(jsText, contentStart) - 1,
            startIndex,
            endIndex: j + 1,
          });
          j += 1;
          break;
        }
        if (c === "\n") {
          break;
        }
        j += 1;
      }
      i = j;
      canStartRegex = false;
      continue;
    }

    // Template literal
    if (ch === "`") {
      const startIndex = i;
      const contentStart = i + 1;
      let j = contentStart;
      let sanitized = "";
      while (j < jsText.length) {
        const c = jsText[j];
        if (c === "\\" && j + 1 < jsText.length) {
          sanitized += jsText.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (c === "$" && jsText[j + 1] === "{") {
          let exprDepth = 1;
          let k = j + 2;
          let exprNewlines = "";
          let exprCanRegex = true;
          while (k < jsText.length && exprDepth > 0) {
            const ec = jsText[k];
            const en = jsText[k + 1];
            if (ec === "\n") {
              exprNewlines += "\n";
              k += 1;
              continue;
            }
            if (/\s/.test(ec)) {
              k += 1;
              continue;
            }
            if (ec === "/" && en === "/") {
              k += 2;
              while (k < jsText.length && jsText[k] !== "\n") k += 1;
              continue;
            }
            if (ec === "/" && en === "*") {
              k += 2;
              while (k < jsText.length && !(jsText[k] === "*" && jsText[k + 1] === "/")) {
                if (jsText[k] === "\n") exprNewlines += "\n";
                k += 1;
              }
              k = Math.min(jsText.length, k + 2);
              continue;
            }
            if (ec === "/" && exprCanRegex) {
              const rEnd = tryScanJsRegexLiteral(jsText, k);
              if (rEnd !== -1) {
                k = rEnd;
                exprCanRegex = false;
                continue;
              }
            }
            if (ec === "'" || ec === '"' || ec === "`") {
              const eq = ec;
              k += 1;
              while (k < jsText.length) {
                if (jsText[k] === "\n") exprNewlines += "\n";
                if (jsText[k] === "\\" && k + 1 < jsText.length) {
                  if (jsText[k + 1] === "\n") exprNewlines += "\n";
                  k += 2;
                  continue;
                }
                if (jsText[k] === eq) {
                  k += 1;
                  break;
                }
                k += 1;
              }
              exprCanRegex = false;
              continue;
            }
            if (/[a-zA-Z_$]/.test(ec)) {
              let wEnd = k + 1;
              while (wEnd < jsText.length && /[a-zA-Z0-9_$]/.test(jsText[wEnd])) wEnd += 1;
              exprCanRegex = REGEX_PREFIX_KEYWORDS.has(jsText.slice(k, wEnd));
              k = wEnd;
              continue;
            }
            if (ec === "{") {
              exprDepth += 1;
              exprCanRegex = true;
            } else if (ec === "}") {
              exprDepth -= 1;
              exprCanRegex = false;
            } else if (REGEX_PREFIX_PUNCT.has(ec)) {
              exprCanRegex = true;
            } else {
              exprCanRegex = false;
            }
            k += 1;
          }
          sanitized += "var(--cse-expr)" + exprNewlines;
          j = k;
          continue;
        }
        if (c === "`") {
          results.push({
            kind: "template",
            raw: jsText.slice(contentStart, j),
            sanitized,
            lineOffset: findLineNumber(jsText, contentStart) - 1,
            startIndex,
            endIndex: j + 1,
          });
          j += 1;
          break;
        }
        sanitized += c;
        j += 1;
      }
      i = j;
      canStartRegex = false;
      continue;
    }

    // Identifiers and keywords
    if (/[a-zA-Z_$]/.test(ch)) {
      let end = i + 1;
      while (end < jsText.length && /[a-zA-Z0-9_$]/.test(jsText[end])) end += 1;
      const word = jsText.slice(i, end);
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      i = end;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < jsText.length && /[0-9a-fA-FxXoObB._eE]/.test(jsText[end])) end += 1;
      canStartRegex = false;
      i = end;
      continue;
    }

    // Multi-char operators
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      canStartRegex = false;
      i += 2;
      continue;
    }
    if (ch === "=" && next === ">") {
      canStartRegex = true;
      i += 2;
      continue;
    }

    if (ch === ")" || ch === "]" || ch === "}") {
      canStartRegex = false;
      i += 1;
      continue;
    }

    canStartRegex = REGEX_PREFIX_PUNCT.has(ch);
    i += 1;
  }

  return results;
}

const JS_CSS_PROP_NAMES = [
  "box-shadow",
  "text-shadow",
  "font-family",
  "font-size",
  "font",
  "background-color",
  "background-image",
  "background",
  "border-color",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border",
  "color",
  "filter",
  "-webkit-filter",
  "outline-color",
  "outline-style",
  "outline-width",
  "outline",
  "text-transform",
  "fill",
  "stroke",
  "caret-color",
  "accent-color",
  "text-decoration-color",
  "column-rule-color",
  "scrollbar-color",
];

const JS_CSS_PROP_SET = new Set(JS_CSS_PROP_NAMES);
const JS_CSS_PROP_ALT = JS_CSS_PROP_NAMES.join("|");

const JS_CSS_PROP_DECL_RE = new RegExp(
  `(?:^|[;{\\s])(?:${JS_CSS_PROP_ALT})\\s*:\\s*[^;{}\n]+`,
  "i"
);

const JS_CSS_PROP_DECL_SEMI_RE = new RegExp(
  `(?:^|[;{\\s])(?:${JS_CSS_PROP_ALT})\\s*:\\s*[^;{}\n]+;`,
  "i"
);

const JS_CSS_PROP_START_RE = new RegExp(`^(${JS_CSS_PROP_ALT})\\s*:`, "i");

function looksLikeCssString(strContent, kind) {
  if (/(?:@font-face\b|@import\b)/i.test(strContent)) return true;
  if (strContent.includes("{") && strContent.includes("}") && JS_CSS_PROP_DECL_RE.test(strContent)) {
    return true;
  }
  if (kind === "template" && JS_CSS_PROP_DECL_RE.test(strContent)) {
    return true;
  }
  // For single/double quoted JS strings, require a declaration ending with ';' to avoid prose false positives
  return JS_CSS_PROP_DECL_SEMI_RE.test(strContent);
}

function findEmbeddedCssDeclStart(rawSeg) {
  let inQuote = null;
  let parenDepth = 0;
  for (let k = 0; k < rawSeg.length; k += 1) {
    const ch = rawSeg[k];
    if (inQuote) {
      if (ch === "\\" && k + 1 < rawSeg.length) {
        k += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth === 0) {
      const prev = k === 0 ? "" : rawSeg[k - 1];
      if (k === 0 || /[\s})]/.test(prev)) {
        if (JS_CSS_PROP_START_RE.test(rawSeg.slice(k))) {
          return k;
        }
      }
    }
  }
  return -1;
}

function parseJsCssDeclarations(body, baseLine, { allowEmbedded = false } = {}) {
  const decls = [];
  let inQuote = null;
  let parenDepth = 0;
  let segStart = 0;
  let line = baseLine;
  let segStartLine = baseLine;

  function flush(endIdx, hasSemi) {
    const rawSeg = body.slice(segStart, endIdx);
    const parsed = parseSingleDeclaration(rawSeg, segStartLine);
    if (
      parsed &&
      (JS_CSS_PROP_SET.has(parsed.prop) || COLOR_VALUE_PROPS.has(parsed.prop) || parsed.prop.startsWith("--"))
    ) {
      decls.push(parsed);
      return;
    }
    if (allowEmbedded) {
      const embeddedIdx = findEmbeddedCssDeclStart(rawSeg);
      if (embeddedIdx !== -1) {
        const prefix = rawSeg.slice(0, embeddedIdx);
        if (hasSemi || prefix.includes("var(--cse-expr)")) {
          const prefixNewlines = (prefix.match(/\n/g) || []).length;
          const embedded = parseSingleDeclaration(rawSeg.slice(embeddedIdx), segStartLine + prefixNewlines);
          if (embedded) {
            decls.push(embedded);
            return;
          }
        }
      }
    }
    if (parsed) {
      decls.push(parsed);
    }
  }

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "\n") line += 1;
    if (inQuote) {
      if (ch === "\\" && i + 1 < body.length) {
        if (body[i + 1] === "\n") line += 1;
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === ";" && parenDepth === 0) {
      flush(i, true);
      segStart = i + 1;
      segStartLine = line;
    }
  }
  flush(body.length, false);
  return decls;
}

function skipJsBalancedGroup(text, startIdx, openCh, closeCh, limit) {
  let depth = 1;
  let i = startIdx + 1;
  while (i < limit && depth > 0) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < limit && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < limit && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i = Math.min(limit, i + 2);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i += 1;
      while (i < limit) {
        if (text[i] === "\\" && i + 1 < limit) {
          i += 2;
          continue;
        }
        if (text[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) depth -= 1;
    i += 1;
  }
  return depth === 0 ? i : -1;
}

function isCssTextRhsStringOperand(text, strStartIndex) {
  const windowStart = Math.max(0, strStartIndex - 1000);
  const windowText = text.slice(windowStart, strStartIndex);
  const assignRe = /\.style\.cssText\s*(?:\+=|=(?!=))/g;
  let match;
  let lastAssignEnd = -1;
  while ((match = assignRe.exec(windowText)) !== null) {
    lastAssignEnd = match.index + match[0].length;
  }
  if (lastAssignEnd === -1) return false;

  const rhsPrefix = windowText.slice(lastAssignEnd);
  let i = 0;
  let lastToken = "start";
  while (i < rhsPrefix.length) {
    const ch = rhsPrefix[i];
    const next = rhsPrefix[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < rhsPrefix.length && rhsPrefix[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < rhsPrefix.length && !(rhsPrefix[i] === "*" && rhsPrefix[i + 1] === "/")) i += 1;
      i = Math.min(rhsPrefix.length, i + 2);
      continue;
    }
    if (ch === ";" || ch === "{" || ch === "}" || ch === "," || ch === "=") {
      return false;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i += 1;
      while (i < rhsPrefix.length) {
        if (rhsPrefix[i] === "\\" && i + 1 < rhsPrefix.length) {
          i += 2;
          continue;
        }
        if (rhsPrefix[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      lastToken = "expr";
      continue;
    }
    if (ch === "(") {
      const closeAfter = skipJsBalancedGroup(rhsPrefix, i, "(", ")", rhsPrefix.length);
      if (closeAfter !== -1) {
        i = closeAfter;
        lastToken = "expr";
        continue;
      }
      if (lastToken === "expr") return false;
      i += 1;
      continue;
    }
    if (ch === "[") {
      const closeAfter = skipJsBalancedGroup(rhsPrefix, i, "[", "]", rhsPrefix.length);
      if (closeAfter !== -1) {
        i = closeAfter;
        lastToken = "expr";
        continue;
      }
      return false;
    }
    if (ch === "+") {
      if (next === "+") {
        i += 2;
        lastToken = "expr";
        continue;
      }
      i += 1;
      lastToken = "+";
      continue;
    }
    if (/[a-zA-Z0-9_$.]/.test(ch)) {
      i += 1;
      while (i < rhsPrefix.length && /[a-zA-Z0-9_$.]/.test(rhsPrefix[i])) i += 1;
      lastToken = "expr";
      continue;
    }
    return false;
  }
  return lastToken === "start" || lastToken === "+";
}

function lintJsText(text, lineOffset, relPath, approvedColors, skipColors, violations) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = lineOffset + i + 1;
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

    if (/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(line)) {
      violations.push(
        makeViolation("cse/no-remote-font", relPath, lineNo, line, "Remote Google Fonts reference is forbidden.")
      );
    }

    // boxShadow property or el.style.boxShadow = ...
    const bsJs =
      /(?:boxShadow\s*:\s*|\.style\.boxShadow\s*=\s*)(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/i.exec(line);
    if (bsJs) {
      const val = (bsJs[1] ?? bsJs[2] ?? bsJs[3] ?? "").trim().toLowerCase();
      if (val && !["none", "inherit", "initial", "unset"].includes(val)) {
        violations.push(
          makeViolation("cse/no-box-shadow", relPath, lineNo, line, "box-shadow is forbidden; use solid borders.")
        );
      }
    }

    // textShadow property or el.style.textShadow = ...
    const tsJs =
      /(?:textShadow\s*:\s*|\.style\.textShadow\s*=\s*)(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/i.exec(line);
    if (tsJs) {
      const val = (tsJs[1] ?? tsJs[2] ?? tsJs[3] ?? "").trim().toLowerCase();
      if (val && !["none", "inherit", "initial", "unset"].includes(val)) {
        violations.push(
          makeViolation("cse/no-text-shadow", relPath, lineNo, line, "text-shadow is forbidden.")
        );
      }
    }

    // filter: drop-shadow / style.filter = drop-shadow
    const filtJs =
      /(?:filter\s*:\s*|\.style\.filter\s*=\s*)(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/i.exec(line);
    if (filtJs) {
      const val = (filtJs[1] ?? filtJs[2] ?? filtJs[3] ?? "");
      if (/\bdrop-shadow\s*\(/i.test(val)) {
        violations.push(
          makeViolation("cse/no-drop-shadow", relPath, lineNo, line, "filter: drop-shadow() is forbidden; use solid borders.")
        );
      }
    }

    // Gradients in string values
    const strGradRe = /(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g;
    let gm;
    while ((gm = strGradRe.exec(line)) !== null) {
      const strVal = gm[1] ?? gm[2] ?? gm[3] ?? "";
      if (/(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(/i.test(strVal)) {
        violations.push(
          makeViolation("cse/no-gradient", relPath, lineNo, line, "CSS gradients are forbidden in CSE surfaces.")
        );
        break;
      }
    }

    if (/(?:textTransform\s*:\s*|\.style\.textTransform\s*=\s*)["'`]uppercase["'`]/i.test(line)) {
      violations.push(
        makeViolation("cse/no-uppercase", relPath, lineNo, line, "textTransform uppercase outside .cse-label style.")
      );
    }

    if (/(?:outline\s*:\s*|\.style\.outline\s*=\s*)["'`](?:none|0(?:px|em|rem|pt|%)?)["'`]/i.test(line)) {
      violations.push(
        makeViolation("cse/no-outline-suppression", relPath, lineNo, line, "outline: none/0 without replacement focus ring.")
      );
    }

    const jsFf =
      /(?:fontFamily\s*:\s*|\.style\.fontFamily\s*=\s*)(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/i.exec(line);
    if (jsFf) {
      const val = (jsFf[1] ?? jsFf[2] ?? jsFf[3] ?? "").trim();
      checkFontFamilyValue(val, relPath, lineNo, line, violations);
      if (/(?:open cherry|var\(--cse-font-display\))/i.test(val)) {
        const fsInline = /fontSize\s*:\s*(?:(\d+(?:\.\d+)?)|["']([^"']+)["'])/i.exec(line);
        if (fsInline) {
          const px = fsInline[1] ? parseFloat(fsInline[1]) : parseFontSizePx(fsInline[2]);
          if (px !== null && px < 16) {
            violations.push(
              makeViolation(
                "cse/open-cherry-min-size",
                relPath,
                lineNo,
                line,
                `Open Cherry must be >= 16px (found ${fsInline[1] || fsInline[2]}).`
              )
            );
          }
        }
      }
    }

    if (!skipColors) {
      // Style object properties AND el.style.<prop> = "..."
      const styleColorRe =
        /(?:\b(?:color|background|backgroundColor|border|borderColor|borderTop|borderRight|borderBottom|borderLeft|borderTopColor|borderRightColor|borderBottomColor|borderLeftColor|outline|outlineColor|caretColor|accentColor|textDecorationColor|fill|stroke|stopColor|floodColor|lightingColor)\s*:\s*|\.style\.(?:color|background|backgroundColor|border|borderColor|borderTop|borderRight|borderBottom|borderLeft|borderTopColor|borderRightColor|borderBottomColor|borderLeftColor|outline|outlineColor|caretColor|accentColor|textDecorationColor|fill|stroke)\s*=\s*)(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/gi;
      let cm;
      while ((cm = styleColorRe.exec(line)) !== null) {
        const val = cm[1] ?? cm[2] ?? cm[3] ?? "";
        checkColorValue(val, relPath, lineNo, line, approvedColors, violations);
      }
    }
  }

  // JSX/TSX SVG attributes
  lintSvgColorAttributes(text, lineOffset, relPath, approvedColors, skipColors, violations);

  // F8: scan all JS string and template literals (regex-aware) for cssText, setAttribute("style", ...),
  // style.setProperty(...), innerHTML/insertAdjacentHTML HTML/<link>/inline styles, and CSS-like strings
  for (const str of extractJsStrings(text)) {
    const content = str.sanitized;
    const raw = str.raw;
    const baseLineOff = lineOffset + str.lineOffset;
    const before = text.slice(Math.max(0, str.startIndex - 200), str.startIndex);

    // a) el.style.cssText = "..." / += "..." (including string operands of a + chain)
    if (isCssTextRhsStringOperand(text, str.startIndex)) {
      const cleanedCssText = stripBlockCommentsPreserveLines(content);
      const decls = parseJsCssDeclarations(cleanedCssText, baseLineOff + 1, { allowEmbedded: true });
      if (decls.length > 0) {
        lintCssNodes(
          [{ kind: "rule", selector: ".js-csstext", lineNo: baseLineOff + 1, declarations: decls, rawBody: content }],
          relPath,
          approvedColors,
          skipColors,
          violations
        );
      }
      continue;
    }

    // b) el.setAttribute("style", "...")
    if (/\.setAttribute\s*\(\s*["'`]style["'`]\s*,\s*$/.test(before)) {
      lintCssBlock(`.js-set-attr { ${content} }`, baseLineOff, relPath, approvedColors, skipColors, violations);
      continue;
    }

    // c) el.style.setProperty("prop", "value")
    const setPropMatch = /\.style\.setProperty\s*\(\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`)\s*,\s*$/.exec(before);
    if (setPropMatch) {
      const propName = (setPropMatch[1] ?? setPropMatch[2] ?? setPropMatch[3] ?? "").trim();
      if (propName) {
        lintCssBlock(`.js-set-prop { ${propName}: ${content}; }`, baseLineOff, relPath, approvedColors, skipColors, violations);
      }
      continue;
    }

    // d) Embedded <style>...</style> inside JS string or template literal
    const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
    let sm;
    let hadStyleBlock = false;
    while ((sm = styleRe.exec(content)) !== null) {
      hadStyleBlock = true;
      const off = baseLineOff + findLineNumber(content, sm.index) - 1;
      lintCssBlock(sm[1], off, relPath, approvedColors, skipColors, violations);
    }

    // e) Embedded <link>, inline style, or SVG attrs (including innerHTML / outerHTML / insertAdjacentHTML)
    const isHtmlSink =
      /(?:\.(?:innerHTML|outerHTML)\s*\+?=\s*|\.insertAdjacentHTML\s*\([^,]+,\s*)$/.test(before);
    if (
      isHtmlSink ||
      /<(?:link|div|span|p|h[1-6]|section|article|button|svg|rect|path|text|style|html|head|body)\b/i.test(raw)
    ) {
      lintHtmlLinksAndInlineStyles(content, baseLineOff, relPath, approvedColors, skipColors, violations);
      lintSvgColorAttributes(content, baseLineOff, relPath, approvedColors, skipColors, violations);
    } else if (!hadStyleBlock && looksLikeCssString(content, str.kind)) {
      // f) Standalone JS string or template literal that looks like CSS (prop: value; or rule block)
      const looksLikeRuleSet = content.includes("{") || /^\s*@import\b/im.test(content);
      if (looksLikeRuleSet) {
        lintCssBlock(content, baseLineOff, relPath, approvedColors, skipColors, violations);
      } else {
        const cleanedDeclStr = stripBlockCommentsPreserveLines(content);
        const decls = parseJsCssDeclarations(cleanedDeclStr, baseLineOff + 1, {
          allowEmbedded: str.kind === "template",
        });
        if (decls.length > 0) {
          lintCssNodes(
            [{ kind: "rule", selector: ".tpl-css", lineNo: baseLineOff + 1, declarations: decls, rawBody: content }],
            relPath,
            approvedColors,
            skipColors,
            violations
          );
        }
      }
    }
  }
}

function dedupeViolations(violations) {
  const seen = new Set();
  const out = [];
  for (const v of violations) {
    const key = `${v.rule}|${v.file}|${v.line}|${v.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

function lintFile(absPath, relPath, approvedColors, allowedColorFiles) {
  const text = fs.readFileSync(absPath, "utf8");
  const ext = path.extname(absPath).toLowerCase();
  const violations = [];
  const skipColors = allowedColorFiles.has(relPath);

  if (ext === ".css") {
    lintCssBlock(text, 0, relPath, approvedColors, skipColors, violations);
  } else if (ext === ".svg") {
    lintSvgColorAttributes(text, 0, relPath, approvedColors, skipColors, violations);
    const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
    let m;
    while ((m = styleRe.exec(text)) !== null) {
      const lineOffset = findLineNumber(text, m.index) - 1;
      lintCssBlock(m[1], lineOffset, relPath, approvedColors, skipColors, violations);
    }
  } else if (ext === ".html" || ext === ".htm") {
    // Strip <script> bodies when checking HTML links/inline styles/SVG attrs so JS strings are checked by lintJsText
    const withoutScripts = text.replace(
      /<script\b[^>]*>[\s\S]*?<\/script>/gi,
      (match) => match.replace(/[^\n]/g, " ")
    );
    lintHtmlLinksAndInlineStyles(withoutScripts, 0, relPath, approvedColors, skipColors, violations);
    lintSvgColorAttributes(withoutScripts, 0, relPath, approvedColors, skipColors, violations);

    // Collect all <style> blocks and share focus-visible selector map across them
    const styleNodesList = [];
    const allNodes = [];
    const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
    let m;
    while ((m = styleRe.exec(text)) !== null) {
      const lineOffset = findLineNumber(text, m.index) - 1;
      const nodes = parseCssNodes(m[1], lineOffset);
      styleNodesList.push(nodes);
      allNodes.push(...nodes);
    }
    const sharedFocusBases = collectFocusVisibleBases(allNodes);
    for (const nodes of styleNodesList) {
      lintCssNodes(nodes, relPath, approvedColors, skipColors, violations, sharedFocusBases);
    }

    // Inline <script> blocks
    const scriptRe = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
    while ((m = scriptRe.exec(text)) !== null) {
      const lineOffset = findLineNumber(text, m.index) - 1;
      lintJsText(m[1], lineOffset, relPath, approvedColors, skipColors, violations);
    }
  } else if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(ext)) {
    lintJsText(text, 0, relPath, approvedColors, skipColors, violations);
  }

  return dedupeViolations(violations);
}

function matchAgainstBaseline(allViolations, baseEntries) {
  const baseCounts = new Map();
  for (const e of baseEntries) {
    const k = `${e.rule}|${e.file}|${e.fingerprint}`;
    baseCounts.set(k, (baseCounts.get(k) || 0) + 1);
  }
  const remainingCounts = new Map(baseCounts);
  const activeViolations = [];
  const keptEntries = [];
  let baselinedCount = 0;

  for (const v of allViolations) {
    const k = `${v.rule}|${v.file}|${v.fingerprint}`;
    const left = remainingCounts.get(k) || 0;
    if (left > 0) {
      remainingCounts.set(k, left - 1);
      baselinedCount += 1;
      keptEntries.push({ rule: v.rule, file: v.file, fingerprint: v.fingerprint });
    } else {
      activeViolations.push(v);
    }
  }

  let fixedBaselineCount = 0;
  for (const left of remainingCounts.values()) {
    fixedBaselineCount += left;
  }

  return { activeViolations, baselinedCount, fixedBaselineCount, keptEntries };
}

function runLint(args) {
  let baselinePath = null;
  let writeBaseline = false;
  let initBaseline = false;
  let acceptNew = false;
  let pruneBaseline = false;
  let allowlistPath = null;
  const inputPaths = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--baseline") {
      baselinePath = args[i + 1];
      i += 1;
    } else if (a === "--write-baseline") {
      writeBaseline = true;
    } else if (a === "--init") {
      initBaseline = true;
    } else if (a === "--accept-new") {
      acceptNew = true;
    } else if (a === "--prune-baseline") {
      pruneBaseline = true;
    } else if (a === "--allowlist") {
      allowlistPath = args[i + 1];
      i += 1;
    } else if (a.startsWith("--")) {
      throw new Error(`Unknown lint option: ${a}`);
    } else {
      inputPaths.push(a);
    }
  }

  const cwd = process.cwd();
  const ignorePatterns = loadIgnorePatterns(cwd);
  const { approvedColors, allowedColorFiles } = loadApprovedColors(allowlistPath);
  const files = collectLintFiles(inputPaths, cwd, ignorePatterns);

  const allViolations = [];
  for (const f of files) {
    allViolations.push(...lintFile(f.absPath, f.relPath, approvedColors, allowedColorFiles));
  }
  allViolations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule)
  );

  if (pruneBaseline) {
    const absBase = path.resolve(cwd, baselinePath || ".cse-lint-baseline.json");
    if (!fs.existsSync(absBase)) {
      console.error(`Baseline file not found: ${absBase}`);
      return 1;
    }
    const baseData = JSON.parse(fs.readFileSync(absBase, "utf8"));
    const { activeViolations, fixedBaselineCount, keptEntries } = matchAgainstBaseline(
      allViolations,
      baseData.entries || []
    );
    if (activeViolations.length > 0) {
      console.error(
        `REFUSED: --prune-baseline only removes fixed entries and cannot run while ${activeViolations.length} new violation(s) exist.`
      );
      for (const v of activeViolations.slice(0, MAX_PRINTED_VIOLATIONS)) {
        console.log(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
      }
      return 1;
    }
    fs.writeFileSync(absBase, JSON.stringify({ version: 1, entries: keptEntries }, null, 2) + "\n");
    console.log(
      `Pruned baseline ${absBase}: removed ${fixedBaselineCount} fixed entry/entries (${keptEntries.length} remaining).`
    );
    return 0;
  }

  if (writeBaseline || initBaseline) {
    const outPath = path.resolve(cwd, baselinePath || ".cse-lint-baseline.json");
    if (fs.existsSync(outPath) && !initBaseline) {
      const existingData = JSON.parse(fs.readFileSync(outPath, "utf8"));
      const { activeViolations } = matchAgainstBaseline(allViolations, existingData.entries || []);
      if (activeViolations.length > 0) {
        if (acceptNew) {
          console.warn(
            `WARNING: --accept-new is adding ${activeViolations.length} new violation(s) to existing baseline ${outPath}.`
          );
        } else {
          console.error(
            `REFUSED: baseline ${outPath} already exists and ${activeViolations.length} new violation(s) would be added. Fix them, run --prune-baseline to remove fixed entries, or pass --accept-new (or --init) explicitly.`
          );
          for (const v of activeViolations.slice(0, MAX_PRINTED_VIOLATIONS)) {
            console.log(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
          }
          return 1;
        }
      }
    }
    const entries = allViolations.map((v) => ({
      rule: v.rule,
      file: v.file,
      fingerprint: v.fingerprint,
    }));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({ version: 1, entries }, null, 2) + "\n");
    console.log(`Wrote baseline (${entries.length} entries across ${files.length} files) to ${outPath}.`);
    return 0;
  }

  let activeViolations = allViolations;
  let fixedBaselineCount = 0;
  let baselinedCount = 0;

  if (baselinePath) {
    const absBase = path.resolve(cwd, baselinePath);
    if (!fs.existsSync(absBase)) {
      console.error(`Baseline file not found: ${absBase}`);
      return 1;
    }
    const baseData = JSON.parse(fs.readFileSync(absBase, "utf8"));
    const matched = matchAgainstBaseline(allViolations, baseData.entries || []);
    activeViolations = matched.activeViolations;
    baselinedCount = matched.baselinedCount;
    fixedBaselineCount = matched.fixedBaselineCount;
  }

  const summaryParts = [
    `cse-kit lint: ${files.length} files scanned`,
    `${activeViolations.length} violations`,
  ];
  if (baselinePath) {
    summaryParts.push(`${baselinedCount} baselined`);
    summaryParts.push(`${fixedBaselineCount} baseline entries fixed`);
  }
  console.log(summaryParts.join(", "));

  if (fixedBaselineCount > 0) {
    console.log(
      `FAIL: ${fixedBaselineCount} baseline entry/entries are now fixed. Run with --prune-baseline to remove them.`
    );
  }

  for (const v of activeViolations.slice(0, MAX_PRINTED_VIOLATIONS)) {
    console.log(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
  }
  if (activeViolations.length > MAX_PRINTED_VIOLATIONS) {
    console.log(`  ... and ${activeViolations.length - MAX_PRINTED_VIOLATIONS} more violations.`);
  }

  return activeViolations.length === 0 && fixedBaselineCount === 0 ? 0 : 1;
}

/* ── Single-File Standalone HTML Bundler ───────────────────────────────── */

function assertNotRemoteUrl(url, context) {
  const trimmed = String(url || "").trim();
  if (/^(?:https?:|\/\/)/i.test(trimmed)) {
    throw new Error(`Refusing remote URL in ${context}: ${trimmed}`);
  }
}

function getKitReleaseRoot() {
  const parentDir = path.resolve(__dirname, "..");
  if (fs.existsSync(path.join(parentDir, "manifest.json"))) {
    try {
      return fs.realpathSync(parentDir);
    } catch {
      return null;
    }
  }
  const pkgVersion = getPackageVersionIfPresent();
  if (pkgVersion) {
    const distCandidate = path.join(parentDir, "dist", `cse-kit-${pkgVersion}`);
    if (fs.existsSync(distCandidate)) {
      try {
        return fs.realpathSync(distCandidate);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function getKitVersion() {
  const manifestPath = path.resolve(__dirname, "../manifest.json");
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (m && typeof m.version === "string" && m.version) return m.version;
    } catch {
      // fall through
    }
  }
  return getPackageVersionIfPresent();
}

function getStandaloneAllowedRoots(realInputPath) {
  const pageDir = path.dirname(realInputPath);
  const repoRoot = findRepoRoot(pageDir);
  const projectRoot = repoRoot ? fs.realpathSync(repoRoot) : pageDir;
  const allowedRoots = [projectRoot];
  const kitReleaseRoot = getKitReleaseRoot();
  if (kitReleaseRoot && !allowedRoots.includes(kitReleaseRoot)) {
    allowedRoots.push(kitReleaseRoot);
  }
  return { pageDir, projectRoot, allowedRoots };
}

function resolveAllowedLocalAsset(rawUrl, baseDir, allowedRoots, context) {
  const trimmed = String(rawUrl || "").trim();
  assertNotRemoteUrl(trimmed, context);
  if (/^file:/i.test(trimmed)) {
    throw new Error(`Refusing file: URL in ${context}: ${trimmed}`);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    throw new Error(`Refusing unsupported URL scheme in ${context}: ${trimmed}`);
  }

  const cleanRel = trimmed.split("#")[0].split("?")[0];
  if (!cleanRel) {
    throw new Error(`Invalid empty local path in ${context}: ${rawUrl}`);
  }
  if (cleanRel.includes("\0") || cleanRel.includes("\\")) {
    throw new Error(`Refusing unsafe local path in ${context}: ${rawUrl}`);
  }
  if (cleanRel.startsWith("/") || path.isAbsolute(cleanRel) || /^[a-zA-Z]:/.test(cleanRel)) {
    throw new Error(`Refusing absolute path in ${context}: ${rawUrl}`);
  }

  const candidate = path.resolve(baseDir, cleanRel);
  let lstat = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    lstat = null;
  }

  if (lstat && lstat.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      throw new Error(`Refusing broken symlink in ${context}: ${rawUrl}`);
    }
    if (!allowedRoots.some((root) => isSameOrInside(realTarget, root))) {
      throw new Error(`Refusing symlink resolving outside allowed roots in ${context}: ${rawUrl}`);
    }
    if (!fs.statSync(realTarget).isFile()) {
      throw new Error(`Local asset is not a regular file in ${context}: ${rawUrl}`);
    }
    return realTarget;
  }

  const preCheck = realOrResolved(candidate);
  if (!allowedRoots.some((root) => isSameOrInside(preCheck, root))) {
    throw new Error(`Refusing path resolving outside allowed roots in ${context}: ${rawUrl}`);
  }
  if (!lstat) {
    throw new Error(`Missing local asset in ${context}: ${rawUrl} (${candidate})`);
  }

  const realTarget = fs.realpathSync(candidate);
  if (!allowedRoots.some((root) => isSameOrInside(realTarget, root))) {
    throw new Error(`Refusing path resolving outside allowed roots in ${context}: ${rawUrl}`);
  }
  if (!fs.statSync(realTarget).isFile()) {
    throw new Error(`Local asset is not a regular file in ${context}: ${rawUrl}`);
  }
  return realTarget;
}

function fileToDataUri(filePath, explicitMime = null) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = explicitMime || MIME_BY_EXT[ext] || "application/octet-stream";
  const b64 = fs.readFileSync(filePath).toString("base64");
  return `data:${mime};base64,${b64}`;
}

function parseUnicodeRange(rangeStr) {
  const ranges = [];
  for (const part of rangeStr.split(",")) {
    const clean = part.trim().toUpperCase();
    if (!clean.startsWith("U+")) continue;
    const spec = clean.slice(2);
    if (spec.includes("-")) {
      const [lo, hi] = spec.split("-");
      ranges.push([parseInt(lo, 16), parseInt(hi, 16)]);
    } else if (spec.includes("?")) {
      const lo = parseInt(spec.replace(/\?/g, "0"), 16);
      const hi = parseInt(spec.replace(/\?/g, "F"), 16);
      ranges.push([lo, hi]);
    } else {
      const cp = parseInt(spec, 16);
      ranges.push([cp, cp]);
    }
  }
  return ranges;
}

function codePointsMatchUnicodeRange(codePoints, rangeStr) {
  const ranges = parseUnicodeRange(rangeStr);
  if (ranges.length === 0) return true;
  for (const cp of codePoints) {
    for (const [lo, hi] of ranges) {
      if (cp >= lo && cp <= hi) return true;
    }
  }
  return false;
}

function decodeBasicEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&mdash;/g, "\u2014")
    .replace(/&ndash;/g, "\u2013")
    .replace(/&middot;/g, "\u00B7")
    .replace(/&nbsp;/g, "\u00A0")
    .replace(/&copy;/g, "\u00A9")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"');
}

function extractPageUsage(html, extraScriptTexts = []) {
  const usedClasses = new Set();
  const usedTags = new Set(["html", "body"]);

  // Extract classes from HTML class attributes
  for (const m of html.matchAll(/(?<=[\s])class\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const val = m[1] ?? m[2] ?? "";
    for (const cls of val.split(/\s+/).filter(Boolean)) {
      usedClasses.add(cls);
    }
  }
  // Also pick up dynamically referenced cse-* / ex-* class names inside inline and inlined scripts
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let sm;
  while ((sm = scriptRe.exec(html)) !== null) {
    for (const cm of sm[1].matchAll(/\b((?:cse|ex)-[a-z0-9-]+)\b/g)) {
      usedClasses.add(cm[1]);
    }
  }
  for (const jsText of extraScriptTexts) {
    for (const cm of jsText.matchAll(/\b((?:cse|ex)-[a-z0-9-]+)\b/g)) {
      usedClasses.add(cm[1]);
    }
  }
  // Extract tag names from HTML (outside style/script)
  const strippedHtml = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  for (const tm of strippedHtml.matchAll(/<([a-z][a-z0-9-]*)\b/gi)) {
    usedTags.add(tm[1].toLowerCase());
  }

  // Visible text code points for unicode-range subsetting
  const visibleText = decodeBasicEntities(strippedHtml.replace(/<[^>]+>/g, " "));
  const codePoints = new Set();
  for (const ch of visibleText) {
    codePoints.add(ch.codePointAt(0));
  }

  return { usedClasses, usedTags, codePoints };
}

function resolveCssVar(val, customProps) {
  let out = val;
  let guard = 0;
  while (/var\(\s*(--[a-z0-9-]+)\s*\)/i.test(out) && guard < 8) {
    out = out.replace(/var\(\s*(--[a-z0-9-]+)\s*\)/gi, (_, name) => customProps.get(name) || `var(${name})`);
    guard += 1;
  }
  return out;
}

function selectorCouldMatchPage(selector, usedClasses, usedTags) {
  for (const rawPart of selector.split(",")) {
    let part = rawPart.trim();
    if (!part) continue;
    // Strip attribute selectors and pseudo-classes/elements
    const cleaned = part
      .replace(/\[[^\]]*\]/g, "")
      .replace(/::?[a-z-]+(?:\([^)]*\))?/gi, "");

    const classes = [...cleaned.matchAll(/\.([a-z0-9_-]+)/gi)].map((m) => m[1]);
    if (classes.some((c) => !usedClasses.has(c))) {
      continue;
    }

    const withoutClassesAndIds = cleaned
      .replace(/\.[a-z0-9_-]+/gi, " ")
      .replace(/#[a-z0-9_-]+/gi, " ");
    const tags = [...withoutClassesAndIds.matchAll(/\b([a-z][a-z0-9-]*)\b/gi)].map((m) =>
      m[1].toLowerCase()
    );
    if (tags.some((t) => !usedTags.has(t))) {
      continue;
    }
    return true;
  }
  return false;
}

function detectUsedFamilyWeights(allCssSegments, html, usage) {
  const customProps = new Map();
  const parsedSegments = [];

  for (const seg of allCssSegments) {
    const nodes = parseCssNodes(seg.css, 0);
    parsedSegments.push(nodes);
    for (const node of nodes) {
      if (node.kind !== "rule") continue;
      for (const d of node.declarations) {
        if (d.prop.startsWith("--cse-font-")) {
          customProps.set(d.prop, d.value);
        }
      }
    }
  }

  // Also parse inline style="..." / style='...'
  const inlineNodes = [];
  for (const m of html.matchAll(/(?<=[\s])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const styleVal = m[1] ?? m[2] ?? "";
    inlineNodes.push(...parseCssNodes(`body { ${styleVal} }`, 0));
  }
  parsedSegments.push(inlineNodes);

  const usedPairs = new Set(); // "family|weight"
  const usedFamilies = new Set();
  const extraBoldFamilies = new Set();

  function addPair(familyRaw, weightRaw) {
    const resolved = resolveCssVar(familyRaw, customProps);
    const families = resolved
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, "").toLowerCase())
      .filter(Boolean);
    const weights = [];
    if (!weightRaw) {
      weights.push("400");
    } else {
      const w = String(weightRaw).replace(/!important/i, "").trim().toLowerCase();
      if (w === "normal") weights.push("400");
      else if (w === "bold") weights.push("600", "700");
      else if (/^\d+$/.test(w)) weights.push(w);
      else weights.push("400");
    }
    for (const fam of families) {
      usedFamilies.add(fam);
      for (const w of weights) {
        usedPairs.add(`${fam}|${w}`);
      }
    }
  }

  for (const nodes of parsedSegments) {
    for (const node of nodes) {
      if (node.kind !== "rule") continue;
      if (!selectorCouldMatchPage(node.selector, usage.usedClasses, usage.usedTags)) continue;
      const ffDecl = node.declarations.find((d) => d.prop === "font-family");
      const fwDecl = node.declarations.find((d) => d.prop === "font-weight");
      if (ffDecl) {
        addPair(ffDecl.value, fwDecl ? fwDecl.value : "400");
      } else if (fwDecl) {
        const w = fwDecl.value.replace(/!important/i, "").trim().toLowerCase();
        if (w === "600" || w === "700" || w === "bold") {
          extraBoldFamilies.add("600");
        }
      }
    }
  }

  // Inherited semibold for strong/b/th tags or font-weight:600 rules on sans/mono
  if (usage.usedTags.has("strong") || usage.usedTags.has("b") || usage.usedTags.has("th") || extraBoldFamilies.has("600")) {
    if (usedFamilies.has("ibm plex sans")) {
      usedPairs.add("ibm plex sans|600");
    }
  }

  return usedPairs;
}

function skipCssComment(text, start) {
  const end = text.indexOf("*/", start + 2);
  return end === -1 ? text.length : end + 2;
}

function skipCssString(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function matchCssUrlAt(text, start) {
  if (text.slice(start, start + 4).toLowerCase() !== "url(") return null;
  if (start > 0 && /[a-z0-9_-]/i.test(text[start - 1])) return null;
  let i = start + 4;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  let rawUrl = "";
  if (i < text.length && (text[i] === '"' || text[i] === "'")) {
    const endStr = skipCssString(text, i);
    rawUrl = text.slice(i + 1, endStr - 1);
    i = endStr;
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text[i] !== ")") return null;
    return { end: i + 1, rawUrl: rawUrl.trim() };
  }
  const urlStart = i;
  while (i < text.length && text[i] !== ")") {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    i += 1;
  }
  if (i >= text.length || text[i] !== ")") return null;
  rawUrl = text.slice(urlStart, i).trim();
  return { end: i + 1, rawUrl };
}

function rewriteCssUrlsOutsideComments(cssText, rewriteFn) {
  let out = "";
  let i = 0;
  while (i < cssText.length) {
    const ch = cssText[i];
    if (ch === "/" && cssText[i + 1] === "*") {
      const end = skipCssComment(cssText, i);
      out += cssText.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipCssString(cssText, i);
      out += cssText.slice(i, end);
      i = end;
      continue;
    }
    if ((ch === "u" || ch === "U") && cssText.slice(i, i + 4).toLowerCase() === "url(") {
      const m = matchCssUrlAt(cssText, i);
      if (m) {
        const orig = cssText.slice(i, m.end);
        out += rewriteFn(orig, m.rawUrl);
        i = m.end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function findMatchingParen(text, openParenIdx) {
  let depth = 1;
  let i = openParenIdx + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "*") {
      i = skipCssComment(text, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipCssString(text, i);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    i += 1;
  }
  return depth === 0 ? i - 1 : -1;
}

function parseImportConditions(rawTrailing) {
  const cleaned = stripBlockCommentsPreserveLines(rawTrailing).trim();
  if (!cleaned) {
    return { layer: null, supports: null, media: "" };
  }
  let rest = cleaned;
  let layer = null;
  let supports = null;

  // Optional layer / layer(<name>)
  const layerFnMatch = /^layer\s*\(/i.exec(rest);
  if (layerFnMatch) {
    const openIdx = rest.indexOf("(");
    const closeIdx = findMatchingParen(rest, openIdx);
    if (closeIdx === -1) {
      throw new Error(`Malformed @import layer() condition: ${rawTrailing.trim()}`);
    }
    layer = rest.slice(openIdx + 1, closeIdx).trim();
    if (!layer) {
      throw new Error(`Empty @import layer() name: ${rawTrailing.trim()}`);
    }
    rest = rest.slice(closeIdx + 1).trim();
  } else if (/^layer(?=$|\s)/i.test(rest)) {
    layer = "";
    rest = rest.slice(5).trim();
  }

  // Optional supports(<condition>)
  const supportsMatch = /^supports\s*\(/i.exec(rest);
  if (supportsMatch) {
    const openIdx = rest.indexOf("(");
    const closeIdx = findMatchingParen(rest, openIdx);
    if (closeIdx === -1) {
      throw new Error(`Malformed @import supports() condition: ${rawTrailing.trim()}`);
    }
    supports = rest.slice(openIdx + 1, closeIdx).trim();
    if (!supports) {
      throw new Error(`Empty @import supports() condition: ${rawTrailing.trim()}`);
    }
    rest = rest.slice(closeIdx + 1).trim();
  }

  // Remaining media query list
  const media = rest;
  if (media) {
    if (media.includes("{") || media.includes("}")) {
      throw new Error(`Malformed @import media condition: ${rawTrailing.trim()}`);
    }
    let depth = 0;
    let i = 0;
    while (i < media.length) {
      const ch = media[i];
      if (ch === '"' || ch === "'") {
        i = skipCssString(media, i);
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth < 0) {
          throw new Error(`Malformed @import media condition: ${rawTrailing.trim()}`);
        }
      }
      i += 1;
    }
    if (depth !== 0) {
      throw new Error(`Malformed @import media condition: ${rawTrailing.trim()}`);
    }
  }

  return { layer, supports, media };
}

function wrapImportedCss(css, cond) {
  let out = css;
  if (cond.media) {
    out = `@media ${cond.media} {\n${out}\n}`;
  }
  if (cond.supports !== null) {
    out = `@supports (${cond.supports}) {\n${out}\n}`;
  }
  if (cond.layer !== null) {
    out = cond.layer ? `@layer ${cond.layer} {\n${out}\n}` : `@layer {\n${out}\n}`;
  }
  return out;
}

function findMatchingBrace(text, openBraceIdx) {
  let depth = 1;
  let i = openBraceIdx + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "*") {
      i = skipCssComment(text, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipCssString(text, i);
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  return depth === 0 ? i - 1 : -1;
}

function inlineCssImportsAndNonFontUrls(cssText, cssDir, allowedRoots, ancestors = new Set()) {
  const absDir = fs.realpathSync(path.resolve(cssDir));
  const fontFaceMarker = "/*__CSE_FF_DIR__:" + absDir + "__*/";

  let result = "";
  let i = 0;
  while (i < cssText.length) {
    const ch = cssText[i];

    // Skip CSS comments untouched (F5)
    if (ch === "/" && cssText[i + 1] === "*") {
      const end = skipCssComment(cssText, i);
      result += cssText.slice(i, end);
      i = end;
      continue;
    }

    // Skip CSS strings untouched
    if (ch === '"' || ch === "'") {
      const end = skipCssString(cssText, i);
      result += cssText.slice(i, end);
      i = end;
      continue;
    }

    // Handle @import statements outside comments/strings (F4 + F1)
    if (ch === "@" && /^@import(?=[\s"'uU])/i.test(cssText.slice(i, i + 8))) {
      let j = i + 7;
      let parenDepth = 0;
      while (j < cssText.length) {
        const c = cssText[j];
        if (c === "/" && cssText[j + 1] === "*") {
          j = skipCssComment(cssText, j);
          continue;
        }
        if (c === '"' || c === "'") {
          j = skipCssString(cssText, j);
          continue;
        }
        if (c === "(") parenDepth += 1;
        else if (c === ")" && parenDepth > 0) parenDepth -= 1;
        else if (c === ";" && parenDepth === 0) break;
        j += 1;
      }
      const stmtEnd = j < cssText.length && cssText[j] === ";" ? j + 1 : j;
      const body = cssText.slice(i + 7, j);

      // Parse target (either url(...) or quoted string) skipping leading whitespace/comments
      let p = 0;
      while (p < body.length) {
        if (/\s/.test(body[p])) {
          p += 1;
        } else if (body[p] === "/" && body[p + 1] === "*") {
          p = skipCssComment(body, p);
        } else {
          break;
        }
      }

      let target = null;
      let afterTarget = p;
      if (body[p] === '"' || body[p] === "'") {
        const endStr = skipCssString(body, p);
        target = body.slice(p + 1, endStr - 1).trim();
        afterTarget = endStr;
      } else if (body.slice(p, p + 4).toLowerCase() === "url(") {
        const um = matchCssUrlAt(body, p);
        if (um) {
          target = um.rawUrl;
          afterTarget = um.end;
        }
      }

      if (target !== null) {
        const cond = parseImportConditions(body.slice(afterTarget));
        const realTarget = resolveAllowedLocalAsset(target, absDir, allowedRoots, "@import");
        if (!ancestors.has(realTarget)) {
          const nextAncestors = new Set(ancestors);
          nextAncestors.add(realTarget);
          const nested = fs.readFileSync(realTarget, "utf8");
          const inlined = inlineCssImportsAndNonFontUrls(
            nested,
            path.dirname(realTarget),
            allowedRoots,
            nextAncestors
          );
          result += wrapImportedCss(inlined, cond);
        }
        i = stmtEnd;
        continue;
      }
    }

    // Handle @font-face blocks outside comments/strings (tagged with cssDir for font filtering pass)
    if (ch === "@" && /^@font-face(?=\s|\{)/i.test(cssText.slice(i, i + 11))) {
      let openIdx = i + 10;
      while (openIdx < cssText.length) {
        if (/\s/.test(cssText[openIdx])) {
          openIdx += 1;
        } else if (cssText[openIdx] === "/" && cssText[openIdx + 1] === "*") {
          openIdx = skipCssComment(cssText, openIdx);
        } else {
          break;
        }
      }
      if (cssText[openIdx] === "{") {
        const closeIdx = findMatchingBrace(cssText, openIdx);
        const blockEnd = closeIdx === -1 ? cssText.length : closeIdx + 1;
        result += `${fontFaceMarker}\n${cssText.slice(i, blockEnd)}`;
        i = blockEnd;
        continue;
      }
    }

    // Rewrite non-font url(...) outside comments/strings/@font-face (F1 + F5)
    if ((ch === "u" || ch === "U") && cssText.slice(i, i + 4).toLowerCase() === "url(") {
      const um = matchCssUrlAt(cssText, i);
      if (um) {
        const raw = um.rawUrl;
        if (!raw || raw.startsWith("data:") || raw.startsWith("#")) {
          result += cssText.slice(i, um.end);
        } else {
          const resolved = resolveAllowedLocalAsset(raw, absDir, allowedRoots, "CSS url()");
          result += `url("${fileToDataUri(resolved)}")`;
        }
        i = um.end;
        continue;
      }
    }

    result += ch;
    i += 1;
  }

  return result;
}

function filterAndInlineFontFaces(cssText, fallbackDir, allowedRoots, usedFamilyWeights, codePoints) {
  let currentDir = fs.realpathSync(path.resolve(fallbackDir));
  let result = "";
  let i = 0;

  while (i < cssText.length) {
    const ch = cssText[i];

    // Handle our internal directory marker comments AND skip all other CSS comments verbatim (F5)
    if (ch === "/" && cssText[i + 1] === "*") {
      const end = skipCssComment(cssText, i);
      const comment = cssText.slice(i, end);
      const dirM = /^\/\*__CSE_FF_DIR__:([\s\S]*?)__\*\/$/.exec(comment);
      if (dirM) {
        currentDir = dirM[1];
        i = end;
        while (i < cssText.length && (cssText[i] === "\n" || cssText[i] === "\r")) i += 1;
      } else {
        result += comment;
        i = end;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const end = skipCssString(cssText, i);
      result += cssText.slice(i, end);
      i = end;
      continue;
    }

    if (ch === "@" && /^@font-face(?=\s|\{)/i.test(cssText.slice(i, i + 11))) {
      let openIdx = i + 10;
      while (openIdx < cssText.length) {
        if (/\s/.test(cssText[openIdx])) {
          openIdx += 1;
        } else if (cssText[openIdx] === "/" && cssText[openIdx + 1] === "*") {
          openIdx = skipCssComment(cssText, openIdx);
        } else {
          break;
        }
      }
      if (cssText[openIdx] === "{") {
        const closeIdx = findMatchingBrace(cssText, openIdx);
        const blockEnd = closeIdx === -1 ? cssText.length : closeIdx + 1;
        const fullBlock = cssText.slice(i, blockEnd);
        const blockBody = stripBlockCommentsPreserveLines(
          cssText.slice(openIdx + 1, closeIdx === -1 ? cssText.length : closeIdx)
        );
        i = blockEnd;

        const decls = parseDeclarations(blockBody, 1);
        const ffDecl = decls.find((d) => d.prop === "font-family");
        const fwDecl = decls.find((d) => d.prop === "font-weight");
        const srcDecl = decls.find((d) => d.prop === "src");
        const urDecl = decls.find((d) => d.prop === "unicode-range");

        if (!srcDecl) continue;

        // Check every url() in src for remote URLs FIRST (even if unused, refuse remote URLs!)
        rewriteCssUrlsOutsideComments(srcDecl.value, (orig, rawUrl) => {
          if (rawUrl && !rawUrl.startsWith("data:")) {
            assertNotRemoteUrl(rawUrl, "@font-face src");
          }
          return orig;
        });

        const family = ffDecl ? ffDecl.value.trim().replace(/^["']|["']$/g, "").toLowerCase() : "";
        const weightRaw = fwDecl ? fwDecl.value.trim().toLowerCase() : "400";
        const weight = weightRaw === "normal" ? "400" : weightRaw === "bold" ? "700" : weightRaw;

        if (family && !usedFamilyWeights.has(`${family}|${weight}`)) {
          continue;
        }
        if (urDecl && !codePointsMatchUnicodeRange(codePoints, urDecl.value)) {
          continue;
        }

        const rewrittenBlock = rewriteCssUrlsOutsideComments(fullBlock, (orig, raw) => {
          if (!raw || raw.startsWith("data:")) return orig;
          const resolved = resolveAllowedLocalAsset(raw, currentDir, allowedRoots, "@font-face src");
          return `url("${fileToDataUri(resolved)}")`;
        });
        result += rewrittenBlock;
        continue;
      }
    }

    result += ch;
    i += 1;
  }

  return result.replace(/\n{3,}/g, "\n\n");
}

function parseSrcset(value) {
  const items = [];
  let i = 0;
  const len = value.length;
  while (i < len) {
    while (i < len && (/\s/.test(value[i]) || value[i] === ",")) i += 1;
    if (i >= len) break;
    const urlStart = i;
    while (i < len && !/\s/.test(value[i])) {
      if (value[i] === ",") {
        const soFar = value.slice(urlStart, i);
        if (!/^data:[^,]*$/i.test(soFar)) {
          break;
        }
      }
      i += 1;
    }
    const url = value.slice(urlStart, i);
    let endedByComma = false;
    if (i < len && value[i] === ",") {
      endedByComma = true;
      i += 1;
    }
    let descriptor = "";
    if (!endedByComma) {
      const descStart = i;
      let parenDepth = 0;
      while (i < len) {
        const ch = value[i];
        if (ch === "(") parenDepth += 1;
        else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
        else if (ch === "," && parenDepth === 0) {
          i += 1;
          break;
        }
        i += 1;
      }
      descriptor = value.slice(descStart, i).replace(/,\s*$/, "").trim();
    }
    if (url) items.push({ url, descriptor });
  }
  return items;
}

function inlineTagUrlAttr(tag, attrName, pageDir, allowedRoots, context, { preserveFragment = false } = {}) {
  const re = new RegExp(
    `(?<=[\\s])${attrName.replace(":", "\\:")}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i"
  );
  return tag.replace(re, (orig, v1, v2, v3) => {
    const raw = (v1 ?? v2 ?? v3 ?? "").trim();
    if (!raw || raw.startsWith("data:") || raw.startsWith("#")) return orig;
    const hashIdx = raw.indexOf("#");
    const fragment = preserveFragment && hashIdx !== -1 ? raw.slice(hashIdx) : "";
    const resolved = resolveAllowedLocalAsset(raw, pageDir, allowedRoots, context);
    const dataUri = fileToDataUri(resolved) + fragment;
    return `${attrName}="${dataUri}"`;
  });
}

function inlineTagSrcsetAttr(tag, pageDir, allowedRoots, context) {
  return tag.replace(
    /(?<=[\s])srcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
    (orig, v1, v2, v3) => {
      const raw = (v1 ?? v2 ?? v3 ?? "").trim();
      if (!raw) return orig;
      const entries = parseSrcset(raw);
      const rewritten = entries.map(({ url, descriptor }) => {
        if (!url || url.startsWith("data:")) {
          return descriptor ? `${url} ${descriptor}` : url;
        }
        const resolved = resolveAllowedLocalAsset(url, pageDir, allowedRoots, context);
        const dataUri = fileToDataUri(resolved);
        return descriptor ? `${dataUri} ${descriptor}` : dataUri;
      });
      return `srcset="${rewritten.join(", ")}"`;
    }
  );
}

export function buildStandaloneHtml(inputHtmlPath) {
  const absInput = path.resolve(inputHtmlPath);
  if (!fs.existsSync(absInput)) {
    throw new Error(`Input HTML file not found: ${absInput}`);
  }
  const realInput = fs.realpathSync(absInput);
  const { pageDir, allowedRoots } = getStandaloneAllowedRoots(realInput);
  let html = fs.readFileSync(realInput, "utf8");

  // F10: substitute build-time version placeholder if present
  const kitVersion = getKitVersion();
  if (kitVersion && html.includes("{{CSE_KIT_VERSION}}")) {
    html = html.replaceAll("{{CSE_KIT_VERSION}}", kitVersion);
  }

  // Mask HTML comments so commented-out tags are never rewritten or rejected
  const htmlComments = [];
  html = html.replace(/<!--[\s\S]*?-->/g, (comment) => {
    const idx = htmlComments.length;
    htmlComments.push(comment);
    return `<!--__CSE_HTML_COMMENT_${idx}__-->`;
  });

  // 1. Process existing inline <style> blocks into cssSegments slots
  const cssSegments = [];
  html = html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_match, attrs, body) => {
    const inlined = inlineCssImportsAndNonFontUrls(body, pageDir, allowedRoots, new Set());
    const idx = cssSegments.length;
    cssSegments.push({ css: inlined, dir: pageDir, attrs });
    return `<!--__CSE_STYLE_SLOT_${idx}__-->`;
  });

  // 2. Process <script> tags: inline local <script src> as data:text/javascript;base64,... (F2 + F3 + F1)
  //    and mask all <script> elements into slots so JS string literals aren't touched by HTML passes
  const scriptSlots = [];
  const inlinedScriptTexts = [];
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (fullMatch, attrs, body) => {
    const srcRe = /(?<=[\s])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
    const srcM = srcRe.exec(attrs);
    let replacement = fullMatch;
    if (srcM) {
      const src = (srcM[1] ?? srcM[2] ?? srcM[3] ?? "").trim();
      if (src && !src.startsWith("data:")) {
        const jsPath = resolveAllowedLocalAsset(src, pageDir, allowedRoots, "<script src>");
        const jsBuf = fs.readFileSync(jsPath);
        inlinedScriptTexts.push(jsBuf.toString("utf8"));
        const dataSrc = `data:text/javascript;base64,${jsBuf.toString("base64")}`;
        const strippedAttrs = attrs.replace(srcRe, "").replace(/\s+/g, " ").trim();
        replacement = strippedAttrs
          ? `<script ${strippedAttrs} src="${dataSrc}"></script>`
          : `<script src="${dataSrc}"></script>`;
      }
    }
    const idx = scriptSlots.length;
    scriptSlots.push(replacement);
    return `<!--__CSE_SCRIPT_SLOT_${idx}__-->`;
  });

  // 3. Guard all remaining resource-loading HTML/SVG tags against remote URLs (F6)
  for (const m of html.matchAll(
    /<(link|img|source|track|iframe|audio|video|embed|object|image|use|feimage)\b[^>]*>/gi
  )) {
    const tag = m[0];
    const tagName = m[1].toLowerCase();
    for (const am of tag.matchAll(
      /(?<=[\s])(xlink:href|href|src|srcset|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
    )) {
      const attrName = am[1].toLowerCase();
      const val = (am[2] ?? am[3] ?? am[4] ?? "").trim();
      if (!val || val.startsWith("data:") || val.startsWith("#")) continue;
      if (attrName === "srcset") {
        for (const { url } of parseSrcset(val)) {
          if (url && !url.startsWith("data:")) assertNotRemoteUrl(url, `<${tagName} srcset>`);
        }
      } else {
        assertNotRemoteUrl(val, `<${tagName} ${attrName}>`);
      }
    }
  }

  // 4. Inline <link rel="stylesheet" ...> and <link rel="...icon..." ...>
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    const relM = /(?<=[\s])rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const hrefM = /(?<=[\s])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const rel = relM ? (relM[1] ?? relM[2] ?? relM[3] ?? "").toLowerCase() : "";
    const href = hrefM ? (hrefM[1] ?? hrefM[2] ?? hrefM[3] ?? "").trim() : "";
    if (!href) return tag;
    if (!href.startsWith("data:")) assertNotRemoteUrl(href, `<link rel="${rel}">`);

    if (rel.split(/\s+/).includes("stylesheet")) {
      if (href.startsWith("data:")) return tag;
      const cssPath = resolveAllowedLocalAsset(href, pageDir, allowedRoots, `<link rel="stylesheet">`);
      const rawCss = fs.readFileSync(cssPath, "utf8");
      const inlined = inlineCssImportsAndNonFontUrls(
        rawCss,
        path.dirname(cssPath),
        allowedRoots,
        new Set([cssPath])
      );
      const mediaM = /(?<=[\s])media\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      const mediaVal = mediaM ? (mediaM[1] ?? mediaM[2] ?? mediaM[3] ?? "").trim() : "";
      const styleAttrs = mediaVal ? ` media="${mediaVal}"` : "";
      const idx = cssSegments.length;
      cssSegments.push({ css: inlined, dir: path.dirname(cssPath), label: href, attrs: styleAttrs });
      return `<!--__CSE_STYLE_SLOT_${idx}__-->`;
    }

    if (rel.includes("icon") && !href.startsWith("data:")) {
      return inlineTagUrlAttr(tag, "href", pageDir, allowedRoots, `<link rel="${rel}">`);
    }

    return tag;
  });

  // 5. Inline all URL-bearing HTML & SVG tags: img, source, video, audio, track, image, use, feImage, embed, object, iframe (F6 + F1)
  html = html.replace(/<img\b[^>]*>/gi, (tag) => {
    let out = inlineTagUrlAttr(tag, "src", pageDir, allowedRoots, "<img src>");
    out = inlineTagSrcsetAttr(out, pageDir, allowedRoots, "<img srcset>");
    return out;
  });

  html = html.replace(/<source\b[^>]*>/gi, (tag) => {
    let out = inlineTagUrlAttr(tag, "src", pageDir, allowedRoots, "<source src>");
    out = inlineTagSrcsetAttr(out, pageDir, allowedRoots, "<source srcset>");
    return out;
  });

  html = html.replace(/<video\b[^>]*>/gi, (tag) => {
    let out = inlineTagUrlAttr(tag, "src", pageDir, allowedRoots, "<video src>");
    out = inlineTagUrlAttr(out, "poster", pageDir, allowedRoots, "<video poster>");
    return out;
  });

  html = html.replace(/<audio\b[^>]*>/gi, (tag) =>
    inlineTagUrlAttr(tag, "src", pageDir, allowedRoots, "<audio src>")
  );

  html = html.replace(/<track\b[^>]*>/gi, (tag) =>
    inlineTagUrlAttr(tag, "src", pageDir, allowedRoots, "<track src>")
  );

  html = html.replace(/<(image|feimage)\b[^>]*>/gi, (tag, tagName) => {
    const low = tagName.toLowerCase();
    let out = inlineTagUrlAttr(tag, "href", pageDir, allowedRoots, `<${low} href>`);
    out = inlineTagUrlAttr(out, "xlink:href", pageDir, allowedRoots, `<${low} xlink:href>`);
    return out;
  });

  html = html.replace(/<use\b[^>]*>/gi, (tag) => {
    let out = inlineTagUrlAttr(tag, "href", pageDir, allowedRoots, "<use href>", {
      preserveFragment: true,
    });
    out = inlineTagUrlAttr(out, "xlink:href", pageDir, allowedRoots, "<use xlink:href>", {
      preserveFragment: true,
    });
    return out;
  });

  html = html.replace(/<embed\b[^>]*>/gi, (tag) =>
    inlineTagUrlAttr(tag, "src", pageDir, allowedRoots, "<embed src>")
  );

  html = html.replace(/<object\b[^>]*>/gi, (tag) =>
    inlineTagUrlAttr(tag, "data", pageDir, allowedRoots, "<object data>")
  );

  html = html.replace(/<iframe\b[^>]*>/gi, (tag) =>
    inlineTagUrlAttr(tag, "src", pageDir, allowedRoots, "<iframe src>")
  );

  // 6. Inline local url(...) and refuse remote url(...) in inline style="..." / style='...' attributes on HTML/SVG tags (F6 + F5 + F1)
  html = html.replace(/<[a-z][a-z0-9:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, (tag) =>
    tag.replace(
      /(?<=[\s])style\s*=\s*("([^"]*)"|'([^']*)')/gi,
      (_match, quoted, doubleVal, singleVal) => {
        const isDouble = quoted.startsWith('"');
        const rawStyle = isDouble ? doubleVal : singleVal;
        const innerQuote = isDouble ? "'" : '"';
        const rewritten = rewriteCssUrlsOutsideComments(rawStyle, (orig, rawUrl) => {
          if (!rawUrl || rawUrl.startsWith("data:") || rawUrl.startsWith("#")) return orig;
          const resolved = resolveAllowedLocalAsset(rawUrl, pageDir, allowedRoots, "inline style url()");
          return `url(${innerQuote}${fileToDataUri(resolved)}${innerQuote})`;
        });
        return isDouble ? `style="${rewritten}"` : `style='${rewritten}'`;
      }
    )
  );

  // Restore <script> slots before extractPageUsage so inline scripts are visible to usage scanner
  for (let i = 0; i < scriptSlots.length; i += 1) {
    html = html.replace(`<!--__CSE_SCRIPT_SLOT_${i}__-->`, () => scriptSlots[i]);
  }

  // 7. Determine used font families/weights & unicode code points, then filter and base64-inline @font-face
  const usage = extractPageUsage(html, inlinedScriptTexts);
  const usedFamilyWeights = detectUsedFamilyWeights(cssSegments, html, usage);

  for (let i = 0; i < cssSegments.length; i += 1) {
    const seg = cssSegments[i];
    const finalCss = filterAndInlineFontFaces(
      seg.css,
      seg.dir,
      allowedRoots,
      usedFamilyWeights,
      usage.codePoints
    ).trim();
    const openTag = seg.attrs && seg.attrs.trim() ? `<style ${seg.attrs.trim()}>` : "<style>";
    const replacement = `${openTag}\n${finalCss}\n  </style>`;
    html = html.replace(`<!--__CSE_STYLE_SLOT_${i}__-->`, () => replacement);
  }

  // Restore original HTML comments last
  for (let i = 0; i < htmlComments.length; i += 1) {
    html = html.replace(`<!--__CSE_HTML_COMMENT_${i}__-->`, () => htmlComments[i]);
  }

  return html;
}

function runStandalone(args) {
  let inputFile = null;
  let outFile = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "-o" || a === "--out") {
      outFile = args[i + 1];
      i += 1;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown standalone option: ${a}`);
    } else if (!inputFile) {
      inputFile = a;
    } else {
      throw new Error(`Unexpected extra argument for standalone: ${a}`);
    }
  }
  if (!inputFile) {
    throw new Error("Expected: cse-kit standalone <page.html> [-o <out.html>]");
  }
  const bundled = buildStandaloneHtml(inputFile);
  if (outFile) {
    const absOut = path.resolve(outFile);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, bundled);
    const bytes = Buffer.byteLength(bundled, "utf8");
    console.log(`Built standalone page ${outFile} (${bytes} bytes).`);
  } else {
    process.stdout.write(bundled);
  }
  return 0;
}

function parseFromArgs(args, { allowForce = false } = {}) {
  let targetDir = null;
  let fromPath = null;
  let force = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--from") {
      fromPath = args[i + 1];
      i += 1;
    } else if (a === "--force" && allowForce) {
      force = true;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else if (!targetDir) {
      targetDir = a;
    } else {
      throw new Error(`Unexpected extra argument: ${a}`);
    }
  }
  if (!targetDir || !fromPath) {
    throw new Error("Expected: <targetDir> --from <releaseDir|tarball.tgz>");
  }
  return { targetDir, fromPath, force };
}

function printUsage() {
  console.log(
    [
      "Usage: cse-kit <command> [options]",
      "",
      "Commands:",
      "  pin <targetDir> --from <distDir|.tgz>                Copy release and write cse-kit.lock.json",
      "  check <targetDir>                                    Verify vendored files against cse-kit.lock.json",
      "  update <targetDir> --from <distDir|.tgz> [--force]   Replace vendored copy with a newer release (runs check first)",
      "  rollback <targetDir> --from <distDir|.tgz> [--force] Replace vendored copy with an older release (runs check first)",
      "  lint [paths...] [--baseline <f>] [--write-baseline] [--init] [--accept-new] [--prune-baseline] [--allowlist <f>]",
      "  standalone <page.html> [-o <out.html>]               Inline local CSS, used fonts, images, and JS into one HTML file",
    ].join("\n")
  );
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    process.exit(0);
  }
  try {
    if (cmd === "pin" || cmd === "update" || cmd === "rollback") {
      const { targetDir, fromPath, force } = parseFromArgs(rest, {
        allowForce: cmd === "update" || cmd === "rollback",
      });
      writeVendorRelease(targetDir, fromPath, cmd, { force });
      process.exit(0);
    }
    if (cmd === "check") {
      if (!rest[0]) throw new Error("Expected: cse-kit check <targetDir>");
      process.exit(checkVendorDir(rest[0]));
    }
    if (cmd === "lint") {
      process.exit(runLint(rest));
    }
    if (cmd === "standalone") {
      process.exit(runStandalone(rest));
    }
    throw new Error(`Unknown command: ${cmd}`);
  } catch (err) {
    console.error(`cse-kit error: ${err.message}`);
    process.exit(1);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
})();
if (isDirectRun) {
  main();
}
