// Verify the actual TS and Cargo dependency graphs. See docs/module-boundaries.md.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const local = (file) => relative(root, file).split(sep).join("/");
const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
if (config.error) throw Error(config.error.messageText);
const { options, fileNames } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
const cache = ts.createModuleResolutionCache(root, (s) => s, options);

const bridges = new Set([
  "backend", "hotkeyWindow", "logBackend", "mcpBackend", "mobileShare", "mobileStage",
  "settings", "syncApi", "terminalTransferFiles", "triggers/store", "alerts",
].map((name) => "src/lib/" + name + ".ts"));
const shared = new Set([
  "AskpassDialog", "EnvBadge", "HostKeyDialog", "MonitorPane", "ProxySection", "ShortcutList", "SyncSettings",
].map((name) => "src/components/app/" + name + ".tsx"));
const decisions = /^src\/lib\/(quickConnect|proxyUi|remoteEdit|keepSession|autoReconnect|terminalCwd|terminalActions|workspaceFit|transferResume)\.ts$/;
const testFile = /\.(?:test|testutil|spec)\.[cm]?[jt]sx?$/;
const shell = /^(?:src\/(?:App|main)\.tsx|src\/components\/)/;

function violation(from, to, typeOnly) {
  if (testFile.test(to)) return "production must not load test code";
  if (from.startsWith("src/lib/") && shell.test(to)) return "libraries must not depend on views";
  if (from.startsWith("src/components/") && /^src\/(?:App|main)\.tsx$/.test(to)) return "views cannot depend on the composition root";
  if (from.startsWith("src/components/ui/") && /^src\/components\/(app|mobile)\//.test(to)) return "UI primitives cannot depend on features";
  if (from.startsWith("src/components/app/") && to.startsWith("src/components/mobile/")) return "desktop cannot depend on mobile views";
  if (from.startsWith("src/components/mobile/") && to.startsWith("src/components/app/") && !shared.has(to)) return "mobile can only use shared desktop controls";
  if (typeOnly) return;
  if (to.startsWith("@tauri-apps/") && !bridges.has(from)) {
    const shellApi = new Map([
      ["src/App.tsx", "@tauri-apps/api/window"],
      ["src/components/app/SettingsPanel.tsx", "@tauri-apps/api/app"],
      ["src/components/app/FilesPane.tsx", "@tauri-apps/api/webview"],
    ]);
    if (shellApi.get(from) !== to) return "route native calls through a platform adapter";
  }
  if (decisions.test(from) && bridges.has(to)) return "decision logic can import adapter types only";
  if (/^src\/lib\/preview/.test(to) && !/^src\/lib\/preview/.test(from) && !bridges.has(from)) return "preview data belongs behind an adapter";
}

// Parse imports rather than matching text. Resolve aliases, .js specifiers and
// directory indexes with the project's compiler options, on all host platforms.
export function checkSource(from, source) {
  const path = resolve(root, from);
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const errors = [];
  const reject = (node, message) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    errors.push(from + ":" + (line + 1) + " -> " + message);
  };
  function edge(spec, typeOnly = false) {
    if (!spec || !ts.isStringLiteralLike(spec)) return;
    const name = spec.text.split(/[?#]/, 1)[0];
    const result = ts.resolveModuleName(name, path, options, ts.sys, cache).resolvedModule;
    const to = result && !result.isExternalLibraryImport ? local(result.resolvedFileName) : name;
    const why = violation(from, to, typeOnly);
    if (why) reject(spec, to + ": " + why);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const c = node.importClause;
      const named = c?.namedBindings;
      edge(node.moduleSpecifier, c?.isTypeOnly || (!c?.name && named && ts.isNamedImports(named) &&
        named.elements.length > 0 && named.elements.every((s) => s.isTypeOnly)));
    } else if (ts.isExportDeclaration(node)) edge(node.moduleSpecifier, node.isTypeOnly);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) edge(node.argument.literal, true);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) edge(node.moduleReference.expression, node.isTypeOnly);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const spec = node.arguments[0];
      if (spec && ts.isStringLiteralLike(spec)) edge(spec);
      else reject(node, "use a literal module name so the dependency can be checked");
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "glob" && ts.isMetaProperty(node.expression.expression)) {
      // Vite expands globs before TypeScript can resolve individual modules.
      const spec = node.arguments[0];
      if (!spec || !ts.isStringLiteralLike(spec) || !spec.text.endsWith(".json")) {
        reject(node, "only static JSON data globs are allowed");
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return errors;
}

// Explicit direct production dependencies. Cargo reports the real package
// name even if the manifest uses an alias. No target filtering: check every OS.
const allowed = {
  core: [], crypto: [], ssh: [], proto: [], mcp: [], telemetry: [], update: [],
  import: ["core"], sessionlog: ["crypto"], sync: ["crypto"],
  store: ["core", "crypto", "import", "sync"],
  vault: ["core", "crypto", "store"],
  unlock: ["crypto", "vault"], services: ["store", "vault"],
  "mobile-keys": ["crypto", "store", "vault"],
  engine: ["core", "crypto", "ssh", "store", "sync", "vault"],
  server: ["crypto", "sync"], e2e: ["core", "ssh"],
  easysshd: ["core", "crypto", "engine", "proto", "sessionlog", "ssh", "store", "sync", "telemetry", "unlock", "vault"],
  "tauri-plugin-device-key": ["mobile-keys"],
  "anixops-ssh": ["core", "crypto", "engine", "mcp", "mobile-keys", "services", "sessionlog", "ssh", "store", "telemetry", "unlock", "update", "vault", "easysshd", "tauri-plugin-device-key"],
};
const short = (s) => s.replace(/^easyssh-/, "");

export function checkCargo(packages) {
  const errors = [];
  for (const pkg of packages) {
    const from = short(pkg.name);
    if (!Object.hasOwn(allowed, from)) {
      errors.push(pkg.name + ": classify this workspace member in scripts/check-boundaries.mjs");
      continue;
    }
    for (const dep of pkg.dependencies) {
      if (dep.kind === "dev") continue;
      const internal = dep.path || /^easyssh(-|d$)|^anixops-ssh$/.test(dep.name);
      const nativeUi = /^tauri(?:-|$)/.test(dep.name);
      if ((internal && !allowed[from].includes(short(dep.name))) ||
          (nativeUi && from !== "anixops-ssh" && from !== "tauri-plugin-device-key")) {
        errors.push(pkg.name + " -> " + dep.name + (dep.target ? " [" + dep.target + "]" : "") + ": forbidden Cargo dependency");
      }
    }
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = fileNames.filter((path) => local(path).startsWith("src/") && !testFile.test(path));
  const errors = files.flatMap((path) => checkSource(local(path), readFileSync(path, "utf8")));
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version=1"], { cwd: root, encoding: "utf8" }));
  errors.push(...checkCargo(meta.packages));
  if (errors.length) {
    console.error(errors.sort().join("\n"));
    process.exitCode = 1;
  } else console.log("Module boundaries OK:", files.length, "frontend sources,", meta.packages.length, "Cargo packages");
}
