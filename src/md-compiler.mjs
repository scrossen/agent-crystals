import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CRYSTAL_VERSION, validateCrystal } from "./crystal.mjs";
import { resolveConfinedPath } from "./runner.mjs";

const realpathNative = fs.realpathSync.native ?? fs.realpathSync;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MUTATING_CMDS = new Set([
  "rm", "mv", "cp", "mkdir", "rmdir", "touch", "chmod", "chown", "tee", "dd", "ln", "install", "sed", "patch",
  "del", "erase", "copy", "xcopy", "robocopy", "move", "ren", "rename", "rd", "md"
]);
const MUTATING_GIT_SUBCMDS = new Set([
  "add", "commit", "push", "pull", "merge", "rebase", "reset", "checkout", "switch",
  "restore", "rm", "mv", "clean", "stash", "cherry-pick", "revert", "am", "apply"
]);
const PATH_HINT_RE = /(?:path|file|dir|folder|module|target|src|script|config)/i;
const PLACEHOLDER_ANGLE_RE = /<([A-Za-z_][A-Za-z0-9_-]{0,63})>/g;
const PLACEHOLDER_MUSTACHE_RE = /\{\{\s*(?:inputs\.)?([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}/g;

function setSafeProp(obj, key, value) {
  if (typeof key !== "string" || key.length === 0 || FORBIDDEN_KEYS.has(key)) return false;
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
  return true;
}

function sanitizeParsedJson(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sanitizeParsedJson);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    setSafeProp(out, k, sanitizeParsedJson(v));
  }
  return out;
}

function slugifyName(raw, fallback = "compiled-crystal") {
  const slug = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return /^[a-z0-9][a-z0-9-]{1,63}$/.test(slug) ? slug : fallback;
}

function slugKey(raw, fallback = "data") {
  const key = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return key || fallback;
}

function stripQuotes(s) {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseSimpleYaml(text) {
  const result = {};
  const lines = text.split(/\r?\n/);
  let currentListKey = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (currentListKey && /^\s*-\s+/.test(rawLine)) {
      const item = stripQuotes(trimmed.replace(/^-\s+/, ""));
      result[currentListKey].push(item);
      continue;
    }

    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) {
      currentListKey = null;
      continue;
    }
    const key = kv[1];
    if (FORBIDDEN_KEYS.has(key)) {
      currentListKey = null;
      continue;
    }
    const valStr = kv[2].trim();
    if (valStr === "") {
      setSafeProp(result, key, []);
      currentListKey = key;
    } else if (valStr.startsWith("[") && valStr.endsWith("]")) {
      currentListKey = null;
      const inner = valStr.slice(1, -1).trim();
      setSafeProp(result, key, inner ? inner.split(",").map((p) => stripQuotes(p)) : []);
    } else if (valStr === "true" || valStr === "false") {
      currentListKey = null;
      setSafeProp(result, key, valStr === "true");
    } else if (/^-?\d+(?:\.\d+)?$/.test(valStr)) {
      currentListKey = null;
      setSafeProp(result, key, Number(valStr));
    } else {
      currentListKey = null;
      setSafeProp(result, key, stripQuotes(valStr));
    }
  }
  return result;
}

function extractFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!match) return { frontmatter: {}, body: markdown };
  return {
    frontmatter: parseSimpleYaml(match[1]),
    body: markdown.slice(match[0].length)
  };
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function tokenizeShellLine(line) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function normalizePlaceholders(token, inputs) {
  let out = token.replace(PLACEHOLDER_ANGLE_RE, (_, name) => {
    if (!FORBIDDEN_KEYS.has(name) && !Object.prototype.hasOwnProperty.call(inputs, name)) {
      setSafeProp(inputs, name, { type: PATH_HINT_RE.test(name) ? "path" : "string", required: true });
    }
    return `{{inputs.${name}}}`;
  });
  out = out.replace(PLACEHOLDER_MUSTACHE_RE, (_, name) => {
    if (!FORBIDDEN_KEYS.has(name) && !Object.prototype.hasOwnProperty.call(inputs, name)) {
      setSafeProp(inputs, name, { type: PATH_HINT_RE.test(name) ? "path" : "string", required: true });
    }
    return `{{inputs.${name}}}`;
  });
  return out;
}

function assignDataSection(dataObj, key, value) {
  const safeKey = FORBIDDEN_KEYS.has(key) ? "data" : key;
  if (!Object.prototype.hasOwnProperty.call(dataObj, safeKey)) {
    setSafeProp(dataObj, safeKey, value);
    return;
  }
  let idx = 2;
  while (Object.prototype.hasOwnProperty.call(dataObj, `${safeKey}_${idx}`)) idx++;
  setSafeProp(dataObj, `${safeKey}_${idx}`, value);
}

function normalizeLocalLinkPath(rawTarget) {
  if (typeof rawTarget !== "string") return null;
  let t = rawTarget.trim();
  if (!t || t.startsWith("#")) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(t)) return null;
  // Strip surrounding <...> if used in Markdown links.
  if (t.startsWith("<") && t.endsWith(">")) t = t.slice(1, -1).trim();
  // Strip optional title suffix (e.g. path "title").
  const spaceIdx = t.search(/\s+/);
  if (spaceIdx > 0) t = t.slice(0, spaceIdx);
  // Strip anchor or query fragment.
  t = t.split("#")[0].split("?")[0].trim();
  t = t.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!t || t.includes("<") || t.includes("{") || t.includes("*")) return null;
  return t;
}

function extractMarkdownLinksFromText(text, sectionHeading, links, seenPaths) {
  const linkRe = /\[([^\]\r\n]+)\]\(([^)\r\n]+)\)/g;
  let m;
  while ((m = linkRe.exec(text)) !== null) {
    const label = m[1].trim();
    const target = normalizeLocalLinkPath(m[2]);
    if (!target || seenPaths.has(target)) continue;
    seenPaths.add(target);
    links.push({ label, path: target, section: sectionHeading ?? "Overview" });
  }
}

function parseMarkdownStructure(body) {
  const lines = body.split(/\r?\n/);
  let firstHeading = null;
  let firstParagraph = null;
  let currentHeading = null;

  const tables = [];
  const fencedBlocks = [];
  const proseLines = [];
  const sections = [];
  const links = [];
  const seenLinkPaths = new Set();

  let currentSection = { id: "overview", heading: "Overview", level: 1, items: [] };
  sections.push(currentSection);

  let paragraphBuf = [];
  let bulletBuf = null;

  const flushParagraph = () => {
    if (paragraphBuf.length > 0) {
      const text = paragraphBuf.join(" ").replace(/\s+/g, " ").trim();
      if (text) currentSection.items.push(text);
      paragraphBuf = [];
    }
  };

  const flushBullet = () => {
    if (bulletBuf !== null) {
      const text = bulletBuf.replace(/\s+/g, " ").trim();
      if (text) currentSection.items.push(text);
      bulletBuf = null;
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block.
    const fenceMatch = /^(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)\s*$/.exec(line.trim());
    if (fenceMatch) {
      flushParagraph();
      flushBullet();
      const marker = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      const lang = fenceMatch[2].toLowerCase();
      const contentLines = [];
      i++;
      while (i < lines.length) {
        const closeRe = new RegExp(`^\\s*${marker}{${len},}\\s*$`);
        if (closeRe.test(lines[i])) {
          i++;
          break;
        }
        contentLines.push(lines[i]);
        i++;
      }
      fencedBlocks.push({ lang, content: contentLines.join("\n"), heading: currentHeading });
      continue;
    }

    // Heading.
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      flushParagraph();
      flushBullet();
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      if (level === 1 && !firstHeading) firstHeading = title;
      if (level >= 2 && firstParagraph === null) firstParagraph = ""; // Stop scanning intro paragraph after first subheading.
      currentHeading = title;
      currentSection = { id: slugKey(title, `section_${sections.length}`), heading: title, level, items: [] };
      sections.push(currentSection);
      i++;
      continue;
    }

    // Markdown table.
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushParagraph();
      flushBullet();
      const headers = splitTableRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim().length > 0) {
        const rawRow = lines[i];
        extractMarkdownLinksFromText(rawRow, currentHeading, links, seenLinkPaths);
        rows.push(splitTableRow(rawRow));
        i++;
      }
      tables.push({ heading: currentHeading, headers, rows });
      continue;
    }

    proseLines.push(line);
    extractMarkdownLinksFromText(line, currentHeading, links, seenLinkPaths);

    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      flushBullet();
    } else {
      const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.*)$/.exec(trimmed);
      if (bulletMatch) {
        flushParagraph();
        flushBullet();
        bulletBuf = bulletMatch[1].trim();
      } else if (bulletBuf !== null && /^\s{2,}/.test(line)) {
        bulletBuf += " " + trimmed;
      } else {
        flushBullet();
        paragraphBuf.push(trimmed);
      }
      if (firstParagraph === null && !trimmed.startsWith("-") && !trimmed.startsWith("*")) {
        firstParagraph = trimmed;
      }
    }
    i++;
  }

  flushParagraph();
  flushBullet();

  const nonEmptySections = sections.filter((s) => s.items.length > 0);
  return {
    firstHeading,
    firstParagraph,
    tables,
    fencedBlocks,
    sections: nonEmptySections,
    links,
    proseText: proseLines.join("\n")
  };
}

function extractChecksFromProse(proseText, workspaceRoot, frontmatter) {
  const checks = [];
  const seen = new Set();

  const addCheck = (chk) => {
    const key = JSON.stringify(chk);
    if (!seen.has(key)) {
      seen.add(key);
      checks.push(chk);
    }
  };

  if (Array.isArray(frontmatter.env)) {
    for (const envName of frontmatter.env) {
      if (typeof envName === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
        addCheck({ envSet: envName });
      }
    }
  }

  const inlineCodeRe = /`([^`\r\n]+)`/g;
  let m;
  while ((m = inlineCodeRe.exec(proseText)) !== null) {
    const token = m[1].trim().replace(/^\.\//, "");
    if (!token || /\s/.test(token) || token.includes("<") || token.includes("{") || token.includes("*")) continue;
    if (token.startsWith("-") || /^[A-Za-z]+:\/\//.test(token)) continue;
    try {
      const { absPath, relPath } = resolveConfinedPath(workspaceRoot, token, { forWrite: false });
      if (relPath === "." || !fs.existsSync(absPath)) continue;
      const st = fs.statSync(absPath);
      if (st.isFile()) addCheck({ fileExists: relPath });
      else if (st.isDirectory()) addCheck({ dirExists: relPath });
    } catch {
      // Ignore non-paths, out-of-workspace, or sensitive paths (.env, .git, .crystals).
    }
  }

  return checks;
}

function extractScriptInputs(script) {
  const inputs = {};
  const annotRe = /\/\/\s*@input\s+([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(path|string|number|boolean)(\?)?/g;
  let m;
  while ((m = annotRe.exec(script)) !== null) {
    setSafeProp(inputs, m[1], { type: m[2], required: m[3] !== "?" });
  }
  const usageRe = /\binputs\.([A-Za-z_][A-Za-z0-9_-]*)\b/g;
  while ((m = usageRe.exec(script)) !== null) {
    const name = m[1];
    if (!FORBIDDEN_KEYS.has(name) && !Object.prototype.hasOwnProperty.call(inputs, name)) {
      setSafeProp(inputs, name, { type: PATH_HINT_RE.test(name) ? "path" : "string", required: true });
    }
  }
  return inputs;
}

function compileShellBlocksToSteps(shellBlocks) {
  const steps = [];
  const inputs = {};
  let writes = false;

  for (const block of shellBlocks) {
    const lines = block.content.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const tokens = tokenizeShellLine(line);
      if (tokens.length === 0) continue;

      const cmd = tokens[0];
      const rawArgs = tokens.slice(1).map((t) => normalizePlaceholders(t, inputs));
      const saveAs = `step_${steps.length + 1}`;

      if (cmd === "cat" && rawArgs.length === 1) {
        steps.push({ tool: "readFile", args: { path: rawArgs[0] }, saveAs });
      } else if (cmd === "ls" && rawArgs.every((a) => !a.startsWith("-"))) {
        steps.push({ tool: "listFiles", args: { path: rawArgs[0] ?? "." }, saveAs });
      } else if (cmd === "git") {
        const sub = rawArgs.find((a) => !a.startsWith("-"));
        if (sub && MUTATING_GIT_SUBCMDS.has(sub)) writes = true;
        steps.push({ tool: "git", args: { args: rawArgs }, saveAs, expect: { exitCode: 0 } });
      } else {
        const base = path.basename(cmd).toLowerCase().replace(/\.exe$/i, "");
        if (MUTATING_CMDS.has(base)) writes = true;
        if ((base === "npm" || base === "pnpm" || base === "yarn" || base === "pip" || base === "pip3") &&
          rawArgs.some((a) => ["install", "add", "publish", "uninstall", "remove", "update"].includes(a))) {
          writes = true;
        }
        steps.push({ tool: "exec", args: { cmd, args: rawArgs }, saveAs, expect: { exitCode: 0 } });
      }
    }
  }
  return { steps, inputs, writes };
}

function extractJsonFromLlmOutput(text) {
  const trimmed = String(text ?? "").trim();
  const fence = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  const candidate = fence ? fence[1].trim() : trimmed;
  return JSON.parse(candidate);
}

function buildLlmCompilePrompt(relFile, markdownText) {
  return [
    "Compile the following Markdown runbook/skill into a single valid Agent Crystal v0.2 JSON object.",
    "Return ONLY valid JSON (no prose).",
    "Schema:",
    '{ "crystal": "0.2", "name": "slug-name", "description": "short summary", "triggers": ["..."],',
    '  "inputs": { "param": { "type": "path|string|number|boolean|enum", "required": true } },',
    '  "checks": [{ "fileExists": "..." }, { "dirExists": "..." }, { "envSet": "..." }],',
    '  "data": { ... },',
    '  "code": { "steps": [{ "tool": "readFile|listFiles|writeFile|exec|git", "args": {}, "saveAs": "s1", "expect": { "exitCode": 0 } }] }',
    '    OR { "script": "async body using { inputs, data, tools, secret, log } returning { ok, summary, result }" },',
    '  "writes": false, "confirm": false }',
    "Rules:",
    "- Never embed secrets, API keys, tokens, or passwords.",
    "- Set writes: true if any step/script writes files or mutates state.",
    "- Extract tables/constants into `data` and executable logic into `code.steps` or `code.script`.",
    `Source file: ${relFile}`,
    "--- BEGIN MARKDOWN ---",
    markdownText,
    "--- END MARKDOWN ---"
  ].join("\n");
}

function buildKnowledgeScript() {
  return [
    "// Compiled knowledge crystal: deterministic zero-token lookup, section reader, and link verifier.",
    "const sections = Array.isArray(data.sections) ? data.sections : [];",
    "const links = Array.isArray(data.links) ? data.links : [];",
    "const tableKeys = Array.isArray(data.tableKeys) ? data.tableKeys : [];",
    "const query = typeof inputs.query === 'string' ? inputs.query.trim() : '';",
    "const sectionArg = typeof inputs.section === 'string' ? inputs.section.trim().toLowerCase() : '';",
    "const verifyLinks = inputs.verifyLinks === true;",
    "",
    "function extractPathsFromText(text) {",
    "  const out = [];",
    "  const linkRe = /\\[[^\\]\\r\\n]+\\]\\(([^)\\r\\n]+)\\)/g;",
    "  let m;",
    "  while ((m = linkRe.exec(text)) !== null) {",
    "    const p = m[1].trim().split('#')[0].split('?')[0].replace(/\\\\/g, '/').replace(/^\\.\\//, '');",
    "    if (p && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(p)) out.push(p);",
    "  }",
    "  return out;",
    "}",
    "",
    "if (verifyLinks) {",
    "  const dirCache = Object.create(null);",
    "  const verified = [];",
    "  const missing = [];",
    "  for (const link of links) {",
    "    const rawPath = String(link.path || '').replace(/\\\\/g, '/').replace(/^\\.\\//, '').replace(/\\/+$/, '');",
    "    if (!rawPath) continue;",
    "    const slash = rawPath.lastIndexOf('/');",
    "    const dir = slash === -1 ? '.' : rawPath.slice(0, slash);",
    "    const base = slash === -1 ? rawPath : rawPath.slice(slash + 1);",
    "    if (!(dir in dirCache)) {",
    "      try {",
    "        const listed = await tools.listFiles(dir);",
    "        const names = new Set();",
    "        const lowerNames = new Set();",
    "        for (const e of (listed.entries || [])) {",
    "          names.add(e.name);",
    "          lowerNames.add(String(e.name).toLowerCase());",
    "        }",
    "        dirCache[dir] = { ok: true, names, lowerNames };",
    "      } catch {",
    "        dirCache[dir] = { ok: false, names: new Set(), lowerNames: new Set() };",
    "      }",
    "    }",
    "    const entry = dirCache[dir];",
    "    if (entry.ok && (entry.names.has(base) || entry.lowerNames.has(base.toLowerCase()))) {",
    "      verified.push(rawPath);",
    "    } else {",
    "      missing.push({ path: rawPath, label: link.label, section: link.section });",
    "    }",
    "  }",
    "  const ok = missing.length === 0;",
    "  return {",
    "    ok,",
    "    summary: ok",
    "      ? `All ${verified.length} linked files in ${data.sourceFile} verified on disk`",
    "      : `Found ${missing.length} missing link(s) out of ${links.length} in ${data.sourceFile}`,",
    "    result: { sourceFile: data.sourceFile, totalLinks: links.length, verifiedCount: verified.length, missingCount: missing.length, missing }",
    "  };",
    "}",
    "",
    "if (sectionArg) {",
    "  const matchedSections = sections.filter((s) =>",
    "    String(s.id || '').toLowerCase().includes(sectionArg) ||",
    "    String(s.heading || '').toLowerCase().includes(sectionArg)",
    "  );",
    "  const matchedTables = {};",
    "  for (const tk of tableKeys) {",
    "    if (tk.toLowerCase().includes(sectionArg)) matchedTables[tk] = data[tk];",
    "  }",
    "  const matchedLinks = links.filter((l) => String(l.section || '').toLowerCase().includes(sectionArg));",
    "  if (matchedSections.length === 0 && Object.keys(matchedTables).length === 0) {",
    "    return {",
    "      ok: false,",
    "      summary: `No section matching '${inputs.section}' in ${data.sourceFile}`,",
    "      result: { availableSections: sections.map((s) => s.id), availableTables: tableKeys }",
    "    };",
    "  }",
    "  return {",
    "    ok: true,",
    "    summary: `Loaded ${matchedSections.length} section(s) matching '${inputs.section}' from ${data.sourceFile}`,",
    "    result: { sourceFile: data.sourceFile, sections: matchedSections, tables: matchedTables, links: matchedLinks }",
    "  };",
    "}",
    "",
    "if (query) {",
    "  const stopWords = new Set(['a','an','and','are','as','at','be','by','for','from','in','into','is','it','of','on','or','that','the','this','to','using','what','which','with']);",
    "  const tokenizeWords = (txt) => {",
    "    const set = new Set();",
    "    for (const w of String(txt || '').toLowerCase().split(/[^a-z0-9]+/)) {",
    "      if (w.length > 0) set.add(w);",
    "    }",
    "    return set;",
    "  };",
    "  const lowerQuery = query.toLowerCase();",
    "  const terms = Array.from(tokenizeWords(lowerQuery)).filter((w) => !stopWords.has(w));",
    "  const computeOtsu = (allScores) => {",
    "    if (allScores.length === 0) return Infinity;",
    "    const distinct = Array.from(new Set(allScores)).sort((a, b) => a - b);",
    "    if (distinct.length <= 1) return distinct[0];",
    "    const n = allScores.length;",
    "    let bestVar = -1;",
    "    let bestT = distinct[1];",
    "    for (let i = 1; i < distinct.length; i++) {",
    "      const t = distinct[i];",
    "      let lc = 0, ls = 0, hc = 0, hs = 0;",
    "      for (const s of allScores) {",
    "        if (s < t) { lc++; ls += s; } else { hc++; hs += s; }",
    "      }",
    "      if (lc === 0 || hc === 0) continue;",
    "      const diff = (ls / lc) - (hs / hc);",
    "      const v = (lc / n) * (hc / n) * diff * diff;",
    "      if (v > bestVar) { bestVar = v; bestT = t; }",
    "    }",
    "    return bestT;",
    "  };",
    "  const rankIdfOtsu = (corpus) => {",
    "    const n = corpus.length;",
    "    if (n === 0) return [];",
    "    const scores = new Array(n).fill(0);",
    "    if (terms.length === 0) {",
    "      for (let i = 0; i < n; i++) { if (corpus[i].words.has(lowerQuery)) scores[i] = 1; }",
    "    } else {",
    "      const idf = [];",
    "      let totalIdf = 0;",
    "      for (const t of terms) {",
    "        let df = 0;",
    "        for (let i = 0; i < n; i++) { if (corpus[i].words.has(t)) df++; }",
    "        if (df > 0) { const w = Math.log((n + 2) / (df + 1)); idf.push([t, w]); totalIdf += w; }",
    "      }",
    "      if (idf.length === 0) return [];",
    "      for (let i = 0; i < n; i++) {",
    "        let sum = 0;",
    "        for (const [t, w] of idf) { if (corpus[i].words.has(t)) sum += w; }",
    "        if (sum > 0 && corpus[i].lower.includes(lowerQuery)) sum += totalIdf;",
    "        scores[i] = sum;",
    "      }",
    "    }",
    "    let minPos = Infinity;",
    "    for (const s of scores) { if (s > 0 && s < minPos) minPos = s; }",
    "    if (!Number.isFinite(minPos)) return [];",
    "    const cutoff = Math.max(computeOtsu(scores), minPos);",
    "    const kept = [];",
    "    for (let i = 0; i < n; i++) { if (scores[i] >= cutoff) kept.push({ index: i, score: scores[i] }); }",
    "    kept.sort((a, b) => b.score - a.score);",
    "    return kept;",
    "  };",
    "  const topicCandidates = [];",
    "  const recommendedSet = new Set();",
    "  for (const tk of tableKeys) {",
    "    const tbl = data[tk];",
    "    if (Array.isArray(tbl)) {",
    "      for (const row of tbl) {",
    "        const text = Object.values(row).join(' ');",
    "        const files = extractPathsFromText(text);",
    "        topicCandidates.push({ lower: text.toLowerCase(), words: tokenizeWords(text), files, entry: { table: tk, row, ...(files.length > 0 ? { files } : {}) } });",
    "      }",
    "    } else if (tbl && typeof tbl === 'object') {",
    "      for (const [k, v] of Object.entries(tbl)) {",
    "        const text = `${k} ${v}`;",
    "        const files = extractPathsFromText(String(v));",
    "        topicCandidates.push({ lower: text.toLowerCase(), words: tokenizeWords(text), files, entry: { table: tk, area: k, detail: v, ...(files.length > 0 ? { files } : {}) } });",
    "      }",
    "    }",
    "  }",
    "  const keptTopics = rankIdfOtsu(topicCandidates).map((r) => topicCandidates[r.index]);",
    "  const matchedTopics = keptTopics.map((t) => t.entry);",
    "  for (const t of keptTopics) { for (const f of t.files) recommendedSet.add(f); }",
    "  const ruleCandidates = [];",
    "  const seenRules = new Set();",
    "  for (const sec of sections) {",
    "    for (const item of (sec.items || [])) {",
    "      if (seenRules.has(item)) continue;",
    "      seenRules.add(item);",
    "      const combined = `${sec.heading} ${item}`;",
    "      const files = extractPathsFromText(item);",
    "      ruleCandidates.push({ lower: combined.toLowerCase(), words: tokenizeWords(combined), files, entry: { section: sec.heading, text: item, ...(files.length > 0 ? { files } : {}) } });",
    "    }",
    "  }",
    "  const keptRules = rankIdfOtsu(ruleCandidates).map((r) => ruleCandidates[r.index]);",
    "  const matchedRules = keptRules.map((r) => r.entry);",
    "  for (const r of keptRules) { for (const f of r.files) recommendedSet.add(f); }",
    "  const linkCandidates = links.map((l) => { const txt = `${l.label} ${l.path} ${l.section}`; return { lower: txt.toLowerCase(), words: tokenizeWords(txt), path: l.path }; });",
    "  for (const r of rankIdfOtsu(linkCandidates)) { recommendedSet.add(linkCandidates[r.index].path); }",
    "  const recommendedFiles = Array.from(recommendedSet);",
    "  const queryResult = { sourceFile: data.sourceFile };",
    "  if (matchedTopics.length > 0) queryResult.matchedTopics = matchedTopics;",
    "  if (matchedRules.length > 0) queryResult.matchedRules = matchedRules;",
    "  if (recommendedFiles.length > 0) queryResult.recommendedFiles = recommendedFiles;",
    "  return {",
    "    ok: true,",
    "    summary: `Matched ${matchedTopics.length} topic(s), ${matchedRules.length} rule(s), and ${recommendedFiles.length} file(s) for '${query}'`,",
    "    result: queryResult",
    "  };",
    "}",
    "",
    "return {",
    "  ok: true,",
    "  summary: `${data.title} (${sections.length} sections, ${tableKeys.length} tables, ${links.length} links)`,",
    "  result: {",
    "    title: data.title,",
    "    sourceFile: data.sourceFile,",
    "    sections: sections.map((s) => ({ id: s.id, heading: s.heading, items: (s.items || []).length })),",
    "    tables: tableKeys,",
    "    linkCount: links.length,",
    "    hint: 'Pass { query: \"...\" }, { section: \"...\" }, or { verifyLinks: true }'",
    "  }",
    "};"
  ].join("\n");
}

const KNOWLEDGE_CRYSTAL_SCRIPT = buildKnowledgeScript();

/**
 * Returns true ONLY if `crystal` is a strictly read-only Knowledge Crystal synthesized
 * by `compileMarkdownFile` (zero shell steps, zero writes, no confirm gate, exact built-in
 * read-only knowledge lookup script).
 */
export function isReadOnlyKnowledgeCrystal(crystal) {
  return Boolean(
    crystal &&
    typeof crystal === "object" &&
    crystal.data?.kind === "knowledge" &&
    crystal.writes === false &&
    crystal.confirm === false &&
    !crystal.code?.steps &&
    typeof crystal.code?.script === "string" &&
    crystal.code.script === KNOWLEDGE_CRYSTAL_SCRIPT &&
    typeof crystal.source?.file === "string" &&
    crystal.source.file.length > 0 &&
    crystal.data?.sourceFile === crystal.source.file
  );
}

/**
 * Compile a workspace Markdown file (.md) into a validated Crystal v0.2 document.
 * Deterministic zero-LLM mode is the default; pass `{ llm }` for optional LLM-assisted compilation
 * with automatic validation and 1 repair attempt.
 *
 * @param {string} mdFilePath - Path relative to workspaceRoot (or absolute path inside workspaceRoot)
 * @param {{ workspaceRoot: string, llm?: (prompt: string) => Promise<string>, name?: string }} options
 */
export async function compileMarkdownFile(mdFilePath, { workspaceRoot, llm, name: explicitName } = {}) {
  if (!workspaceRoot) throw new Error("workspaceRoot is required");

  const rootReal = realpathNative(workspaceRoot);
  let relInput = mdFilePath;
  if (path.isAbsolute(mdFilePath)) {
    const absReal = realpathNative(mdFilePath);
    relInput = path.relative(rootReal, absReal);
  }
  const { absPath, relPath } = resolveConfinedPath(workspaceRoot, relInput, { forWrite: false });
  const rawBytes = fs.readFileSync(absPath);
  const sha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");
  const stat = fs.statSync(absPath);
  const markdownText = rawBytes.toString("utf8");
  const source = {
    file: relPath,
    sha256,
    lastWriteUtc: stat.mtime.toISOString(),
    compiledUtc: new Date().toISOString()
  };

  // Optional LLM-assisted mode with strict validation + 1 repair attempt.
  if (typeof llm === "function") {
    const prompt = buildLlmCompilePrompt(relPath, markdownText);
    let lastErrors = [];
    let lastRaw = "";

    for (let attempt = 0; attempt < 2; attempt++) {
      const currentPrompt = attempt === 0
        ? prompt
        : `${prompt}\n\nPrevious JSON output failed validation with errors:\n- ${lastErrors.join("\n- ")}\nReturn ONLY the corrected Crystal v0.2 JSON object.\nPrevious output:\n${lastRaw}`;
      lastRaw = await llm(currentPrompt);
      let candidate;
      try {
        candidate = extractJsonFromLlmOutput(lastRaw);
      } catch (err) {
        lastErrors = [`Invalid JSON: ${err.message}`];
        continue;
      }
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        candidate.crystal = CRYSTAL_VERSION;
        candidate.source = source; // Always stamp real source hash from disk.
        if (explicitName) candidate.name = slugifyName(explicitName, candidate.name);
      }
      const check = validateCrystal(candidate);
      if (check.ok) return candidate;
      lastErrors = check.errors;
    }
    throw new Error(`LLM compilation failed validation after repair attempt: ${lastErrors.join("; ")}`);
  }

  // Deterministic zero-LLM compilation mode.
  const { frontmatter, body } = extractFrontmatter(markdownText);
  const { firstHeading, firstParagraph, tables, fencedBlocks, sections, links, proseText } = parseMarkdownStructure(body);

  const fileStem = path.basename(relPath, path.extname(relPath));
  const name = slugifyName(explicitName || frontmatter.name || firstHeading || fileStem, slugifyName(fileStem, "compiled-crystal"));
  const description = String(frontmatter.description || firstParagraph || firstHeading || `Compiled from ${relPath}`).trim();

  let triggers;
  if (Array.isArray(frontmatter.triggers) && frontmatter.triggers.length > 0) {
    triggers = frontmatter.triggers.map((t) => String(t).trim()).filter(Boolean);
  } else if (typeof frontmatter.triggers === "string" && frontmatter.triggers.trim()) {
    triggers = [frontmatter.triggers.trim()];
  } else {
    const tSet = new Set();
    if (firstHeading) tSet.add(firstHeading.toLowerCase());
    tSet.add(name.replace(/-/g, " "));
    if (fileStem && fileStem.toLowerCase() !== name) tSet.add(fileStem.toLowerCase());
    triggers = Array.from(tSet);
  }

  // 1. Extract data from Markdown tables + json/yaml fenced blocks.
  const data = {};
  const tableKeys = [];
  for (const tbl of tables) {
    const key = slugKey(tbl.heading, "table");
    const beforeKeys = new Set(Object.keys(data));
    if (tbl.headers.length === 2) {
      const map = {};
      for (const row of tbl.rows) {
        if (row.length >= 2 && row[0].length > 0) setSafeProp(map, row[0], row[1]);
      }
      assignDataSection(data, key, map);
    } else {
      const colKeys = tbl.headers.map((h, idx) => slugKey(h, `col_${idx + 1}`));
      const list = tbl.rows.map((row) => {
        const obj = {};
        colKeys.forEach((ck, idx) => { setSafeProp(obj, ck, row[idx] ?? ""); });
        return obj;
      });
      assignDataSection(data, key, list);
    }
    for (const k of Object.keys(data)) {
      if (!beforeKeys.has(k)) tableKeys.push(k);
    }
  }

  for (const blk of fencedBlocks) {
    if (blk.lang === "json") {
      try {
        const parsed = sanitizeParsedJson(JSON.parse(blk.content));
        if (blk.heading) {
          assignDataSection(data, slugKey(blk.heading, "json_data"), parsed);
        } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            setSafeProp(data, k, v);
          }
        } else {
          assignDataSection(data, "json_data", parsed);
        }
      } catch {
        // Ignore non-JSON illustrative blocks.
      }
    } else if (blk.lang === "yaml" || blk.lang === "yml") {
      const parsed = parseSimpleYaml(blk.content);
      if (Object.keys(parsed).length > 0) {
        assignDataSection(data, slugKey(blk.heading, "yaml_data"), parsed);
      }
    }
  }

  // 2. Extract workspace-verified fileExists / dirExists / envSet checks.
  const checks = extractChecksFromProse(proseText, workspaceRoot, frontmatter);

  // 3. Extract code: prefer explicit @crystal-script JS block; then unmarked JS (when no shell); then shell steps;
  //    finally synthesize a read-only Knowledge Crystal script for prose/table/link reference docs (MEMORY.md, AGENTS.md, etc.).
  const jsBlocks = fencedBlocks.filter((b) => ["js", "javascript", "mjs"].includes(b.lang));
  const shellBlocks = fencedBlocks.filter((b) => ["bash", "sh", "shell", "zsh"].includes(b.lang));
  const scriptBlock =
    jsBlocks.find((b) => /\/\/\s*@crystal-script\b/.test(b.content)) ||
    (shellBlocks.length === 0
      ? jsBlocks.find((b) => /\b(tools|inputs|data)\b/.test(b.content) && /\breturn\b/.test(b.content))
      : null);

  let code;
  let inputs = {};
  let detectedWrites = false;

  if (scriptBlock) {
    const cleanedScript = scriptBlock.content.replace(/^\s*\/\/\s*@crystal-script[^\r\n]*\r?\n?/, "").trim();
    code = { script: cleanedScript };
    inputs = extractScriptInputs(cleanedScript);
    if (/\btools\.(?:writeFile|exec)\b/.test(cleanedScript)) detectedWrites = true;
  } else {
    const compiled = compileShellBlocksToSteps(shellBlocks);
    if (compiled.steps.length > 0) {
      code = { steps: compiled.steps };
      inputs = compiled.inputs;
      detectedWrites = compiled.writes;
    } else if (tables.length > 0 || sections.length > 0 || links.length > 0) {
      // Knowledge / policy / index Markdown document -> Data + Code Knowledge Crystal.
      const mergedLinks = [...links];
      const seenPaths = new Set(mergedLinks.map((l) => l.path));
      for (const chk of checks) {
        const p = chk.fileExists || chk.dirExists;
        if (p && !seenPaths.has(p)) {
          seenPaths.add(p);
          mergedLinks.push({ label: path.basename(p), path: p, section: "Inline reference" });
        }
      }
      setSafeProp(data, "kind", "knowledge");
      setSafeProp(data, "title", firstHeading || fileStem);
      setSafeProp(data, "sourceFile", relPath);
      setSafeProp(data, "tableKeys", tableKeys);
      setSafeProp(data, "sections", sections);
      setSafeProp(data, "links", mergedLinks);
      code = { script: KNOWLEDGE_CRYSTAL_SCRIPT };
      inputs = {
        query: { type: "string", required: false },
        section: { type: "string", required: false },
        verifyLinks: { type: "boolean", required: false }
      };
      detectedWrites = false;
    } else {
      throw new Error(`No executable js/javascript or bash/sh code blocks found in ${relPath}`);
    }
  }

  const writes = frontmatter.writes === true || detectedWrites;
  const confirm = frontmatter.confirm === true;

  const crystal = {
    crystal: CRYSTAL_VERSION,
    name,
    description,
    source,
    triggers,
    inputs,
    checks,
    data,
    code,
    writes,
    confirm
  };

  const validation = validateCrystal(crystal);
  if (!validation.ok) {
    throw new Error(`Compiled Crystal failed validation: ${validation.errors.join("; ")}`);
  }
  return crystal;
}
