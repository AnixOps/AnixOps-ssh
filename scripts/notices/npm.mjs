// Print the notice after npm ci. No registry, clock, platform-dependent paths
// or package code execution. CI compares stdout to notices/npm.txt.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const utf8 = new TextDecoder("utf-8", { fatal: true });
const read = (file) => utf8.decode(readFileSync(join(root, file))).replace(/\r\n?/g, "\n");
const json = (file) => JSON.parse(read(file));
const hash = (data) => createHash("sha256").update(data).digest("hex");
const compact = (text) => text.trim().replace(/\s+/g, " ");
const clean = (text) => text.replace(/[ \t]+$/gm, "").trim();
const lock = json("package-lock.json");
assert.equal(lock.lockfileVersion, 3, "Review npm lockfile format");
const { packages } = lock;
assert.deepEqual(packages[""].dependencies, json("package.json").dependencies, "Stale production lockfile");

// Include npm's devOptional entries too (e.g. optional production peer types).
const production = Object.keys(packages).filter((key) => key && !packages[key].dev).sort();
assert(production.length, "No npm production packages");
for (const key of ["", ...production]) {
  const pkg = packages[key];
  const required = new Set(Object.keys(pkg.dependencies ?? {}));
  for (const dep of Object.keys(pkg.peerDependencies ?? {})) {
    if (!pkg.peerDependenciesMeta?.[dep]?.optional) required.add(dep);
  }
  for (const dep of required) {
    // Resolve npm's hoisted and nested dependencies from the lockfile itself.
    let parent = key;
    while (!production.includes(`${parent && parent + "/"}node_modules/${dep}`)) {
      assert(parent, `${key || "root"}: missing production dependency ${dep}`);
      parent = parent.split("/node_modules/").slice(0, -1).join("/node_modules/");
    }
  }
}

const entries = new Map();
const bodies = new Map();
function component(id, license) {
  assert(license && !/[|\r\n]/.test(id + license), `Invalid package or license: ${id}`);
  if (!entries.has(id)) entries.set(id, { license, refs: new Set() });
  const item = entries.get(id);
  assert.equal(item.license, license, `Inconsistent licenses for ${id}`);
  return (file, text) => {
    const body = clean(text);
    assert(body && !body.includes("\0"), `Missing or invalid ${id}/${file}`);
    if (!bodies.has(body)) bodies.set(body, String(bodies.size + 1).padStart(3, "0"));
    item.refs.add(`${file} [${bodies.get(body)}]`);
  };
}

// Compare complete grants, ignoring line wraps only. Keep every package's
// own copyright, extra clauses and Apache appendix with its index entry.
const mitStart = "Permission is hereby granted, free of charge";
const xtermLicense = read("node_modules/@xterm/xterm/LICENSE");
const mit = xtermLicense.slice(xtermLicense.indexOf(mitStart));
const apache = read("node_modules/@tauri-apps/api/LICENSE-APACHE-2.0");
assert.equal(hash(compact(mit)), "fe2a9817987f862eaced948f0468c7f51d2fedfc48c5c505b246a49a3870e9a5");
assert.equal(hash(compact(apache)), "59d8f0ba87ad9a2f1a431123c8d16646e5b89ba53653e818f16d136d77263c99");

function licenseText(file, text, add) {
  const start = text.indexOf(mitStart);
  if (start !== -1) {
    const header = text.slice(0, start);
    assert(/copyright/i.test(header), `Missing MIT attribution in ${file}`);
    if (compact(text.slice(start)) === compact(mit)) {
      add(file, header);
      add("MIT terms", mit);
    } else {
      // DefinitelyTyped omits the final period. Preserve that variant as-is.
      assert.equal(compact(text.slice(start)) + ".", compact(mit), `Review MIT text in ${file}`);
      add(file, text);
    }
    return "MIT";
  }
  const end = "END OF TERMS AND CONDITIONS";
  if (text.includes(end)) {
    const split = text.indexOf(end) + end.length;
    assert.equal(compact(text.slice(0, split)), compact(apache), `Review Apache terms in ${file}`);
    add(file, apache);
    if (text.slice(split).trim()) add(`${file} appendix`, text.slice(split));
    return "Apache-2.0";
  }
  add(file, text);
  const digest = hash(compact(text));
  if (digest === "af93aae01d81892cee5aaeb0fdd29c1ab6852d4f0e9f8b49a3611a405a93cc5a") return "ISC";
  if (digest === "6e38f558fa4f47b4b46ec19ef2a9dcf8b2082fd2fe05d3e00d02738d365d5a21") return "0BSD";
  throw new Error(`Review license text in ${file}`);
}

// npm does not list webpack-inlined packages in the consumer's lockfile.
// To update, verify each registry tarball's SHA-512 and match the bytes of
// each mapped file against that release. Record source and hash in the manifest.
const bundled = json("scripts/notices/npm-embedded.json");
const embedded = new Map();
function scanMap(id, file, source, collect) {
  const map = JSON.parse(source);
  for (const [i, path] of (map.sources ?? []).entries()) {
    const content = map.sourcesContent?.[i];
    if (content) collect(content);
    const parts = path.replaceAll("\\", "/").split(/(?:^|\/)node_modules\//);
    if (parts.length === 1) continue;
    assert(id === bundled.host && file === "lib/addon-image.js.map", `Review embedded code in ${id}/${file}: ${path}`);
    assert(content, `Missing source map content: ${path}`);
    embedded.set(parts.at(-1), hash(content));
  }
}

// Do not traverse symlinks or the next package's node_modules.
function* files(dir, prefix = "") {
  for (const file of readdirSync(join(root, dir, prefix), { withFileTypes: true })) {
    const path = prefix + file.name;
    if (file.isDirectory() && file.name !== "node_modules") yield* files(dir, path + "/");
    if (file.isFile()) yield path;
  }
}

function inspect(dir) {
  const locked = packages[dir];
  const { name, version, license } = json(`${dir}/package.json`);
  const id = `${name}@${version}`;
  assert.equal(name, locked.name ?? dir.split("node_modules/").at(-1), dir);
  assert.equal(version, locked.version, dir);
  assert.equal(license, locked.license, dir);
  assert(locked.integrity, `Missing registry integrity for ${id}`);
  const add = component(id, license);
  const found = new Set();
  const headers = new Set();
  const collect = (source) => {
    // A package LICENSE can omit credits carried in source comments, e.g.
    // AriaKit, Fabrice Bellard, Microsoft and the React JSX runtime.
    for (const match of source.matchAll(/^[\t /*#!-]*((?:MIT License, )?(?:Copyright[ \t]+(?:\(c\)|\d{4})|©[ \t]*\d{4})[^\r\n]*)/gim)) {
      headers.add(match[1].replace(/<br>$/, "").trim());
    }
  };
  const paths = [...files(dir)].sort();
  for (const file of paths) {
    const path = `${dir}/${file}`;
    // An icon can itself be called copyright.js.
    if (file.endsWith(".map")) {
      scanMap(id, file, read(path), collect);
    } else if (/\.(?:[cm]?[jt]sx?|css)$/i.test(file)) {
      collect(read(path));
    } else if (/(^|\/)(licen[cs]e|copying)(?:[._-]|$)/i.test(file) && !file.endsWith(".spdx")) {
      found.add(licenseText(file, read(path), add));
    } else if (/(^|[/.])(?:licen[cs]es?|notices?|copyright(?:notice)?|patents?|authors|third[-_]?party)(?:[._-]|$)/i.test(file)) {
      add(file, read(path));
    } else if (/\.(?:md|txt)$/i.test(file)) {
      collect(read(path));
    } else if (/\.(?:woff2?|ttf|otf|eot|wasm)$/i.test(file)) {
      throw new Error(`Review bundled asset ${path}`);
    }
  }
  if (headers.size) add("Source credits", [...headers].sort().join("\n"));

  if (name.startsWith("@tauri-apps/")) {
    const spdx = read(`${dir}/LICENSE.spdx`);
    assert(spdx.includes("PackageCopyrightText:") && ["MIT", "Apache-2.0"].every((l) => spdx.includes("PackageLicenseDeclared: " + l)), id);
    if (name.startsWith("@tauri-apps/plugin-")) {
      // plugins-workspace/v2/LICENSE_MIT and LICENSE_APACHE-2.0 have the
      // same terms as @tauri-apps/api. npm plugin tarballs only carry SPDX.
      for (const file of ["LICENSE-MIT", "LICENSE-APACHE-2.0"]) {
        found.add(licenseText(file, read(`node_modules/@tauri-apps/api/${file}`), add));
      }
    }
    if (name === "@tauri-apps/api") {
      const notice = read("node_modules/tslib/CopyrightNotice.txt");
      assert(read(`${dir}/external/tslib/tslib.es6.js`).includes(clean(notice)), "Review embedded tslib");
      add("External tslib", notice);
    }
  }
  if (name === "tslib") assert(paths.includes("CopyrightNotice.txt"), id);
  if (name === "lucide-react") {
    assert(read(`${dir}/LICENSE`).includes("Feather (MIT)"), `Review Feather credits in ${id}`);
    add("Feather MIT terms", mit);
  }
  if (name === "@xterm/addon-image") {
    assert.equal(id, bundled.host);
    assert.equal(locked.integrity, bundled.integrity);
    const credits = read(`${dir}/lib/addon-image.js.LICENSE.txt`);
    assert.equal(hash(compact(credits)), "12419ccbb3cf939896a77673d74478264fac07ac554a8ff61167091ed4e51534", id);
  }
  assert.deepEqual([...found].sort(), license.split(" OR ").sort(), `Missing or unexpected license for ${id}`);
}

for (const dir of production) inspect(dir);
assert(entries.has(bundled.host), "Review embedded xterm packages");
for (const pkg of bundled.packages) {
  assert.equal(pkg.license, "MIT");
  assert(pkg.integrity.startsWith("sha512-") && pkg.tarball.endsWith(`/${pkg.name}-${pkg.version}.tgz`), pkg.name);
  assert(pkg.source && Object.keys(pkg.sha256).length, pkg.name);
  for (const [file, digest] of Object.entries(pkg.sha256)) {
    const path = `${pkg.name}/${file}`;
    assert.equal(embedded.get(path), digest, `Review embedded ${path}`);
    embedded.delete(path);
  }
  const add = component(`${pkg.name}@${pkg.version}`, pkg.license);
  add(`In ${bundled.host}`, pkg.attribution);
  add("MIT terms", mit);
}
assert.deepEqual([...embedded.keys()], [], "Unreviewed embedded dependencies");

// The shipped stylesheet imports Tailwind. Include Vite's client helpers,
// excluding the build tool's own server and development dependencies.
for (const [name, file] of [["tailwindcss", "LICENSE"], ["vite", "LICENSE.md"]]) {
  const dir = `node_modules/${name}`;
  const { version, license } = json(`${dir}/package.json`);
  assert.equal(version, packages[dir].version, dir);
  assert.equal(license, "MIT", dir);
  const core = read(`${dir}/${file}`).split("# Licenses of bundled dependencies")[0];
  assert.equal(licenseText(file, core, component(`${name}@${version}`, license)), "MIT");
}

// The design kit keeps a Fontsource subset even when the client uses system fonts.
const fonts = "src/design/fonts";
assert.deepEqual([...files(fonts)].filter((file) => /\.(woff2?|ttf|otf|eot)$/i.test(file)), ["InterVariable-latin.woff2"]);
const inter = read(`${fonts}/inter.css`).match(/@fontsource-variable\/inter ([\d.]+)\. /);
assert(inter, "Review vendored Inter source");
const ofl = read(`${fonts}/OFL.txt`);
assert.equal(hash(compact(ofl)), "7bbfcf7f9d7cd9358678e8b11a53b62b29773ed7c4119a5fdfc44e31bb63e52f");
assert.equal(hash(readFileSync(join(root, fonts, "InterVariable-latin.woff2"))), "3100e775e8616cd2611beecfa23a4263d7037586789b43f035236a2e6fbd4c62");
component(`@fontsource-variable/inter@${inter[1]}`, "OFL-1.1")("OFL.txt", ofl);

const lines = [
  "npm packages and bundled components",
  "",
  "This inventory covers production dependencies from package-lock.json,",
  "including optional peer types, embedded code and front-end runtime assets.",
  "The Inter font accompanies the design kit. The client uses system fonts.",
  "The index links each credit to its license terms and supplementary notices.",
  "",
  "Component index",
];
for (const id of [...entries.keys()].sort()) {
  const { license, refs } = entries.get(id);
  assert(refs.size, `No notices for ${id}`);
  lines.push(`${id} | ${license} | ${[...refs].join(", ")}`);
}
lines.push("", "License texts and notices");
for (const [body, number] of bodies) lines.push("", `----- [${number}] -----`, "", body);
process.stdout.write(lines.join("\n") + "\n");
