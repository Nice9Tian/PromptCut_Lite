/**
 * Static AST gatekeepers for architectural layering, `shared/` purity, `src <-> server` boundary
 * isolation, and file-level production cycle (SCC) prevention.
 * Run: node --test src/layering.test.mjs
 *
 * Expected dependency flow (strictly unidirectional):
 *
 *   shared/ (pure universal data models, math, wire protocols — zero Node built-ins, zero DOM globals)
 *     ← src/kernel
 *       ← src/render / src/online
 *         ← src/store / src/voice / src/ai
 *           ← src/editor / src/mcp / src/export
 *
 *   shared/ ← server/ (Node-side runtime, Vite plugins, bakery, docservice)
 *
 * `src/` and `server/` must NEVER import each other's production code modules directly.
 * All code imports (static `import`/`export ... from`, `import type`, TS inline `import("...")`,
 * JSDoc `import("...")`, and dynamic `import("...")`) are parsed via the TypeScript AST.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SRC);

/** Which layers under `src/` each layer is forbidden from importing (zero allowlisted exceptions). */
const FORBIDDEN = {
  kernel: ["render", "editor", "mcp", "ai", "store", "cards", "parts", "online", "voice", "export"],
  render: ["editor", "mcp", "ai", "store", "voice", "export"],
  online: ["editor", "mcp", "ai", "store", "voice"],
  store: ["editor", "mcp", "ai", "voice", "export"],
  voice: ["editor", "mcp", "export"],
  ai: ["editor"],
};

/**
 * Expected backend 3-tier unidirectional flow under `server/`:
 *
 *   server/lib/** (low-level domain-agnostic leaf utilities)
 *     ← server/pipelines/** & server/<domain>/** (mid-tier coordination, pipelines, domain services)
 *       ← server/vite-plugins/** (Vite HTTP/middleware route adapters)
 */
const SERVER_DOMAIN_DIRS = [
  "agent",
  "asset-store",
  "auth",
  "bakery",
  "docservice",
  "lan",
  "recovery",
  "render-node",
  "render-queue",
  "runners",
  "tools",
  "vision",
  "voice",
  "web",
];

const DOM_GLOBALS = new Set([
  "window",
  "document",
  "navigator",
  "localStorage",
  "sessionStorage",
  "HTMLElement",
  "HTMLCanvasElement",
  "SVGElement",
]);

const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.split("/")[0]]));
const isNodeBuiltinSpec = (spec) =>
  spec.startsWith("node:") || NODE_BUILTINS.has(spec) || (NODE_BUILTINS.has(spec.split("/")[0]) && !spec.includes(".") && !spec.startsWith("@"));

const CODE_RE = /\.(ts|tsx|mts|mjs|js|jsx|d\.mts|d\.ts)$/;
const ASSET_RE = /\.(json|css|svg|png|woff2?|txt|md)(\?.*)?$/i;
const SKIP_DIR = new Set(["node_modules", ".git", "dist", "out", ".cache", "runtime", "release", "target"]);
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx", ".d.mts", ".d.ts"];

function isProductionFile(rel) {
  if (rel.startsWith("src/testing/")) return false;
  if (rel.startsWith("server/test/")) return false;
  if (/\.test\./.test(rel)) return false;
  if (/-harness\./.test(rel)) return false;
  return CODE_RE.test(rel);
}

function collectProductionFiles() {
  const out = [];
  for (const top of ["shared", "src", "server"]) {
    const abs = path.join(ROOT, top);
    if (!fs.existsSync(abs)) continue;
    (function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIR.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else {
          const rel = path.relative(ROOT, full).replace(/\\/g, "/");
          if (isProductionFile(rel)) out.push(rel);
        }
      }
    })(abs);
  }
  return out.sort();
}

function resolveRelative(fromRel, spec) {
  if (!spec.startsWith(".")) return null;
  const clean = spec.split("?")[0];
  if (ASSET_RE.test(clean)) return null;
  const base = path.resolve(ROOT, path.dirname(fromRel), clean);
  const cands = RESOLVE_EXTS.map((e) => base + e);
  if (clean.endsWith(".mjs")) cands.push(base.slice(0, -4) + ".mts", base.slice(0, -4) + ".d.mts");
  if (clean.endsWith(".js")) cands.push(base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx", base.slice(0, -3) + ".d.ts");
  for (const idx of ["index.ts", "index.tsx", "index.mjs", "index.js", "index.d.ts", "index.d.mts"]) {
    cands.push(path.join(base, idx));
  }
  for (const c of cands) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return path.relative(ROOT, c).replace(/\\/g, "/");
    }
  }
  return null;
}

function scriptKindFor(rel) {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (rel.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (rel.endsWith(".mjs") || rel.endsWith(".js")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parseSourceFile(rel) {
  const abs = path.join(ROOT, rel);
  const text = fs.readFileSync(abs, "utf8");
  return ts.createSourceFile(abs, text, ts.ScriptTarget.ESNext, true, scriptKindFor(rel));
}

/** Extract all module edges (static, type, TS import() type, JSDoc import(), and dynamic import()). */
function extractModuleSpecs(sf) {
  const specs = []; // { spec, kind: 'static' | 'type' | 'importType' | 'dynamic' }
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push({ spec: node.moduleSpecifier.text, kind: node.importClause?.isTypeOnly ? "type" : "static" });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push({ spec: node.moduleSpecifier.text, kind: node.isTypeOnly ? "type" : "static" });
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        specs.push({ spec: node.argument.literal.text, kind: "importType" });
      }
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
        specs.push({ spec: node.arguments[0].text, kind: "dynamic" });
      }
    }
    if (Array.isArray(node.jsDoc)) {
      for (const doc of node.jsDoc) visit(doc);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

function collectBindingNames(binding, scope) {
  if (!binding) return;
  if (ts.isIdentifier(binding)) {
    scope.add(binding.text);
  } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, scope);
    }
  }
}

function collectBlockDeclarations(node, scope) {
  const scanStmt = (stmt) => {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, scope);
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) {
      scope.add(stmt.name.text);
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      if (stmt.importClause.name) scope.add(stmt.importClause.name.text);
      const nb = stmt.importClause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) scope.add(nb.name.text);
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) scope.add(el.name.text);
      }
    }
  };
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) {
    for (const stmt of node.statements) scanStmt(stmt);
  } else if (ts.isCaseClause(node) || ts.isDefaultClause(node)) {
    for (const stmt of node.statements) scanStmt(stmt);
  }
}

function createsScope(node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isClassLike(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node)
  );
}

function isNonReferenceIdentifier(node) {
  const p = node.parent;
  if (!p) return false;
  // PropertyAccessExpression right-hand side (`obj.document`), EXCEPT `globalThis.document` / `globalThis.window`
  if (ts.isPropertyAccessExpression(p) && p.name === node) {
    return !(ts.isIdentifier(p.expression) && p.expression.text === "globalThis");
  }
  if (ts.isQualifiedName(p) && p.right === node) return true;
  if (
    (ts.isPropertyAssignment(p) ||
      ts.isPropertySignature(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isMethodSignature(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isEnumMember(p)) &&
    p.name === node
  ) {
    return true;
  }
  if ((ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === node) return true;
  if (ts.isImportSpecifier(p) && (p.propertyName === node || p.name === node)) return true;
  if (ts.isExportSpecifier(p) && p.name === node && p.propertyName) return true;
  if (ts.isBindingElement(p) && (p.propertyName === node || p.name === node)) return true;
  if (
    (ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isClassDeclaration(p) ||
      ts.isClassExpression(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isTypeAliasDeclaration(p) ||
      ts.isTypeParameterDeclaration(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isImportClause(p) ||
      ts.isNamespaceImport(p)) &&
    p.name === node
  ) {
    return true;
  }
  return false;
}

/** Find free DOM global references and `getBuiltinModule` calls inside a `shared/` AST. */
function inspectSharedPurity(rel, sf) {
  const domHits = [];
  const builtinCalls = [];
  const scopes = [];
  const isShadowed = (name) => scopes.some((s) => s.has(name));

  const visit = (node) => {
    const pushed = createsScope(node);
    if (pushed) {
      const scope = new Set();
      collectBlockDeclarations(node, scope);
      if (ts.isFunctionLike(node)) {
        if (node.name && ts.isIdentifier(node.name)) scope.add(node.name.text);
        for (const param of node.parameters) collectBindingNames(param.name, scope);
        if (node.typeParameters) for (const tp of node.typeParameters) scope.add(tp.name.text);
      }
      if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isClassLike(node)) && node.typeParameters) {
        for (const tp of node.typeParameters) scope.add(tp.name.text);
      }
      if ((ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
        for (const decl of node.initializer.declarations) collectBindingNames(decl.name, scope);
      }
      if (ts.isCatchClause(node) && node.variableDeclaration) {
        collectBindingNames(node.variableDeclaration.name, scope);
      }
      scopes.push(scope);
    }

    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const callee = ts.isPropertyAccessExpression(expr) ? expr.name.text : ts.isIdentifier(expr) ? expr.text : null;
      if (callee === "getBuiltinModule") {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        builtinCalls.push(`${rel}:${line + 1}: getBuiltinModule(...)`);
      }
    }

    if (ts.isIdentifier(node) && DOM_GLOBALS.has(node.text)) {
      if (!isNonReferenceIdentifier(node)) {
        // `globalThis.window` is a global reference even if `window` is shadowed locally
        const viaGlobalThis = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node && ts.isIdentifier(node.parent.expression) && node.parent.expression.text === "globalThis";
        if (viaGlobalThis || !isShadowed(node.text)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          domHits.push(`${rel}:${line + 1}: ${viaGlobalThis ? `globalThis.${node.text}` : node.text}`);
        }
      }
    }

    ts.forEachChild(node, visit);
    if (pushed) scopes.pop();
  };

  visit(sf);
  return { domHits, builtinCalls };
}

/** Tarjan's strongly connected components algorithm (returns SCCs of size > 1 or self-loops). */
function findSccs(nodes, adj) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];

  function strongconnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || adj.get(v)?.has(v)) {
        sccs.push(comp.sort());
      }
    }
  }

  for (const v of nodes) {
    if (!indices.has(v)) strongconnect(v);
  }
  return sccs.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

// Parse all production files once and build the module graphs.
const PROD_FILES = collectProductionFiles();
const PROD_SET = new Set(PROD_FILES);
const adjAll = new Map();
const adjStatic = new Map();
const parsedFiles = new Map();
const fileSpecs = new Map();

for (const rel of PROD_FILES) {
  const sf = parseSourceFile(rel);
  const specs = extractModuleSpecs(sf);
  parsedFiles.set(rel, sf);
  fileSpecs.set(rel, specs);
  adjAll.set(rel, new Set());
  adjStatic.set(rel, new Set());
  for (const { spec, kind } of specs) {
    const target = resolveRelative(rel, spec);
    if (!target || !PROD_SET.has(target)) continue;
    adjAll.get(rel).add(target);
    if (kind !== "dynamic") adjStatic.get(rel).add(target);
  }
}

const layerOf = (rel) => rel.slice("src/".length).split("/")[0];

/* ------------------------------------------------------------------ 1. shared/ purity */

test("shared/** has zero module edges to src/** or server/**", () => {
  const offenders = [];
  for (const rel of PROD_FILES) {
    if (!rel.startsWith("shared/")) continue;
    for (const target of adjAll.get(rel)) {
      if (target.startsWith("src/") || target.startsWith("server/")) {
        offenders.push(`${rel} -> ${target}`);
      }
    }
  }
  assert.deepEqual(offenders.sort(), [], `shared/ must not depend on src/ or server/:\n${offenders.join("\n")}`);
});

test("shared/** has zero Node built-in imports and zero getBuiltinModule calls", () => {
  const offenders = [];
  for (const rel of PROD_FILES) {
    if (!rel.startsWith("shared/")) continue;
    for (const { spec } of fileSpecs.get(rel)) {
      if (isNodeBuiltinSpec(spec)) offenders.push(`${rel} -> ${spec}`);
    }
    const { builtinCalls } = inspectSharedPurity(rel, parsedFiles.get(rel));
    offenders.push(...builtinCalls);
  }
  assert.deepEqual(offenders.sort(), [], `shared/ must not import Node built-ins or call getBuiltinModule:\n${offenders.join("\n")}`);
});

test("shared/** has zero free browser DOM global references", () => {
  const offenders = [];
  for (const rel of PROD_FILES) {
    if (!rel.startsWith("shared/")) continue;
    const { domHits } = inspectSharedPurity(rel, parsedFiles.get(rel));
    offenders.push(...domHits);
  }
  assert.deepEqual(offenders.sort(), [], `shared/ must not reference browser DOM globals:\n${offenders.join("\n")}`);
});

/* ------------------------------------------------------------------ 2. src <-> server isolation */

test("src/** has zero production code module edges to server/**", () => {
  const offenders = [];
  for (const rel of PROD_FILES) {
    if (!rel.startsWith("src/")) continue;
    for (const target of adjAll.get(rel)) {
      if (target.startsWith("server/")) offenders.push(`${rel} -> ${target}`);
    }
  }
  assert.deepEqual(offenders.sort(), [], `src/ must not import server/ modules (move shared modules to shared/):\n${offenders.join("\n")}`);
});

test("server/** has zero production code module edges to src/**", () => {
  const offenders = [];
  for (const rel of PROD_FILES) {
    if (!rel.startsWith("server/")) continue;
    for (const target of adjAll.get(rel)) {
      if (target.startsWith("src/")) offenders.push(`${rel} -> ${target}`);
    }
  }
  assert.deepEqual(offenders.sort(), [], `server/ must not import src/ modules (move shared modules to shared/):\n${offenders.join("\n")}`);
});

/* ------------------------------------------------------------------ 3. Frontend unidirectional layering */

for (const [layer, forbidden] of Object.entries(FORBIDDEN)) {
  if (!fs.existsSync(path.join(SRC, layer))) continue;
  test(`src/${layer} does not import ${forbidden.join(" / ")}`, () => {
    const offenders = [];
    for (const rel of PROD_FILES) {
      if (!rel.startsWith(`src/${layer}/`)) continue;
      for (const target of adjAll.get(rel)) {
        if (!target.startsWith("src/")) continue;
        if (forbidden.includes(layerOf(target))) offenders.push(`${rel} -> ${target}`);
      }
    }
    assert.deepEqual(offenders.sort(), [], `src/${layer} has reverse dependencies on upper layers:\n${offenders.join("\n")}`);
  });
}

/* ------------------------------------------------------------------ 4. Backend 4-tier unidirectional layering */

test("server/lib/** has zero direct or transitive module edges to server/pipelines/**, server/routes/**, server/vite-plugins/**, or server/prod-server.mjs", () => {
  const offenders = [];
  for (const start of PROD_FILES) {
    if (!start.startsWith("server/lib/")) continue;
    const seen = new Set([start]);
    const queue = [[start, [start]]];
    while (queue.length > 0) {
      const [cur, chain] = queue.shift();
      for (const next of adjAll.get(cur) || []) {
        if (
          next.startsWith("server/pipelines/") ||
          next.startsWith("server/routes/") ||
          next.startsWith("server/vite-plugins/") ||
          next === "server/prod-server.mjs"
        ) {
          offenders.push([...chain, next].join(" -> "));
          continue;
        }
        if (!seen.has(next)) {
          seen.add(next);
          queue.push([next, [...chain, next]]);
        }
      }
    }
  }
  assert.deepEqual(
    offenders.sort(),
    [],
    `server/lib/** must not directly or transitively depend on upper server tiers:\n${offenders.join("\n")}`,
  );
});

test("server/pipelines/** and server/<domain>/** have zero module edges to server/routes/**, server/vite-plugins/**, or server/prod-server.mjs", () => {
  const allowedPrefixes = ["server/pipelines/", ...SERVER_DOMAIN_DIRS.map((d) => `server/${d}/`)];
  const offenders = [];
  for (const rel of PROD_FILES) {
    if (!allowedPrefixes.some((p) => rel.startsWith(p))) continue;
    for (const target of adjAll.get(rel)) {
      if (
        target.startsWith("server/routes/") ||
        target.startsWith("server/vite-plugins/") ||
        target === "server/prod-server.mjs"
      ) {
        offenders.push(`${rel} -> ${target}`);
      }
    }
  }
  assert.deepEqual(
    offenders.sort(),
    [],
    `server/pipelines/** and server/<domain>/** must not depend on server/routes/**, server/vite-plugins/**, or server/prod-server.mjs:\n${offenders.join("\n")}`,
  );
});

test("server/routes/** has zero module edges to server/vite-plugins/** or server/prod-server.mjs", () => {
  const offenders = [];
  for (const rel of PROD_FILES) {
    if (!rel.startsWith("server/routes/")) continue;
    for (const target of adjAll.get(rel)) {
      if (target.startsWith("server/vite-plugins/") || target === "server/prod-server.mjs") {
        offenders.push(`${rel} -> ${target}`);
      }
    }
  }
  assert.deepEqual(
    offenders.sort(),
    [],
    `server/routes/** must not depend on server/vite-plugins/** or server/prod-server.mjs:\n${offenders.join("\n")}`,
  );
});

test('server/** outside server/vite-plugins/** has zero imports from "vite"', () => {
  const offenders = [];
  for (const rel of PROD_FILES) {
    if (!rel.startsWith("server/") || rel.startsWith("server/vite-plugins/")) continue;
    for (const { spec } of fileSpecs.get(rel) || []) {
      if (spec === "vite" || spec.startsWith("vite/")) {
        offenders.push(`${rel} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(
    offenders.sort(),
    [],
    `server/** outside server/vite-plugins/** must not import from "vite":\n${offenders.join("\n")}`,
  );
});

test("server/ root contains zero loose production code files outside server/mcp-server.mjs and server/prod-server.mjs", () => {
  const allowedRoot = new Set(["server/mcp-server.mjs", "server/prod-server.mjs"]);
  const loose = PROD_FILES.filter((rel) => /^server\/[^/]+$/.test(rel) && !allowedRoot.has(rel));
  assert.deepEqual(
    loose.sort(),
    [],
    `server/ root must not contain loose code files outside server/mcp-server.mjs and server/prod-server.mjs:\n${loose.join("\n")}`,
  );
});

/* ------------------------------------------------------------------ 5. File-level production SCCs */

test("shared/** + src/** has zero file-level production SCCs (all edge kinds including dynamic import)", () => {
  const feNodes = PROD_FILES.filter((f) => f.startsWith("shared/") || f.startsWith("src/"));
  const feAdj = new Map(feNodes.map((f) => [f, new Set([...adjAll.get(f)].filter((t) => t.startsWith("shared/") || t.startsWith("src/")))]));
  const sccs = findSccs(feNodes, feAdj);
  assert.deepEqual(
    sccs.map((c) => c.join(" <-> ")),
    [],
    `Frontend/shared production cycle(s) detected:\n${sccs.map((c) => `  [${c.length}] ${c.join(" <-> ")}`).join("\n")}`,
  );
});

test("shared/** + src/** + server/** has zero static/type file-level production SCCs", () => {
  const sccs = findSccs(PROD_FILES, adjStatic);
  assert.deepEqual(
    sccs.map((c) => c.join(" <-> ")),
    [],
    `Static/type production cycle(s) detected:\n${sccs.map((c) => `  [${c.length}] ${c.join(" <-> ")}`).join("\n")}`,
  );
});

test("shared/** + src/** + server/** has zero all-edge file-level production SCCs (including dynamic import)", () => {
  const sccs = findSccs(PROD_FILES, adjAll).map((c) => c.join(" <-> "));
  assert.deepEqual(
    sccs,
    [],
    `Production cycle(s) detected across shared/** + src/** + server/**:\n${sccs.map((s) => `  ${s}`).join("\n")}`,
  );
});
