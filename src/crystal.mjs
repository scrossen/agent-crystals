import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const CRYSTAL_VERSION = "0.2";
export const VALID_INPUT_TYPES = Object.freeze(["path", "string", "number", "boolean", "enum"]);
export const VALID_TOOLS = Object.freeze(["readFile", "listFiles", "writeFile", "exec", "git"]);

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Baseline Zero-Secret detection rules (ordered for deterministic scrubbing). */
const SECRET_RULES = [
  {
    name: "pem_private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
  },
  {
    name: "github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g
  },
  {
    name: "openai_or_api_sk_key",
    pattern: /\bsk-(?:proj-|ant-|svcacct-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g
  },
  {
    name: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g
  },
  {
    name: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g
  },
  {
    name: "slack_token",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g
  },
  {
    name: "jwt_token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
  },
  {
    name: "bearer_token",
    pattern: /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{12,}/gi
  },
  {
    name: "url_basic_auth",
    pattern: /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s/]+/g
  },
  {
    name: "cli_secret_flag",
    pattern: /(?:^|[\s;|&])(?:--api[-_]?key|--token|--password|--passwd|--secret|--access[-_]?token|--auth[-_]?token)(?:=|[ \t]+)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"';|&]+)/gi
  },
  {
    name: "cli_basic_auth",
    pattern: /(?:^|[\s;|&])-u[ \t]+(?:"[^"\r\n:]+:[^"\r\n]+"|'[^'\r\n:]+:[^'\r\n]+'|[^\s"':;|&]+:[^\s"';|&]+)/g
  },
  {
    name: "secret_assignment",
    pattern: /\b(?:password|passwd|pwd|token|secret|api[_-]?key|apikey|access[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret)[ \t]*=[ \t]*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s"'`,;{}]{4,})/gi
  }
];

const SUSPICIOUS_KEY_RE = /^(?:password|passwd|api[_-]?key|apikey|secret|token|private[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|bearer[_-]?token|authorization|cookie|set-cookie)$/i;
const REDACTED_RE = /^\[REDACTED(?::[A-Za-z0-9_.-]+)?\]$/;
const LEADING_SEP_RE = /^[\s;|&]+/;

function isPlainObject(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function scanForSecrets(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const findings = [];
  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    let m;
    while ((m = rule.pattern.exec(text)) !== null) {
      const lead = LEADING_SEP_RE.exec(m[0]);
      const offset = lead ? lead[0].length : 0;
      findings.push({ rule: rule.name, index: m.index + offset, length: m[0].length - offset });
      if (m[0].length === 0) rule.pattern.lastIndex++;
    }
  }
  return findings;
}

export function containsSecret(text) {
  return scanForSecrets(text).length > 0;
}

export function scrubSecrets(text, extraSecrets = []) {
  if (typeof text !== "string" || text.length === 0) return typeof text === "string" ? text : "";
  let out = text;
  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, (matched) => {
      const lead = LEADING_SEP_RE.exec(matched);
      const prefix = lead ? lead[0] : "";
      return `${prefix}[REDACTED:${rule.name}]`;
    });
  }
  if (Array.isArray(extraSecrets) && extraSecrets.length > 0) {
    const sorted = extraSecrets
      .filter((s) => typeof s === "string" && s.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const secretVal of sorted) {
      if (out.includes(secretVal)) {
        out = out.split(secretVal).join("[REDACTED:runtime_secret]");
      }
    }
  }
  return out;
}

export function scanValueForSecrets(value, basePath = "") {
  const findings = [];
  const seen = new Set();

  function walk(node, curPath) {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      for (const hit of scanForSecrets(node)) {
        findings.push({ path: curPath || "/", rule: hit.rule });
      }
      return;
    }
    if (typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], `${curPath}/${i}`);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      const childPath = `${curPath}/${k}`;
      for (const hit of scanForSecrets(k)) {
        findings.push({ path: childPath, rule: hit.rule });
      }
      if (
        SUSPICIOUS_KEY_RE.test(k) &&
        typeof v === "string" &&
        v.trim().length > 0 &&
        !REDACTED_RE.test(v.trim())
      ) {
        findings.push({ path: childPath, rule: "secret_property_literal" });
      }
      walk(v, childPath);
    }
  }

  walk(value, basePath);
  return findings;
}

export function scrubValue(value, extraSecrets = []) {
  if (typeof value === "string") return scrubSecrets(value, extraSecrets);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, extraSecrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "__proto__") continue;
      const cleanKey = scrubSecrets(k, extraSecrets);
      if (cleanKey === "__proto__") continue;
      const cleanVal = SUSPICIOUS_KEY_RE.test(k) && typeof v === "string" && v.trim().length > 0
        ? "[REDACTED:secret_property_literal]"
        : scrubValue(v, extraSecrets);
      Object.defineProperty(out, cleanKey, {
        value: cleanVal,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  }
  return value;
}

/** Deterministic JSON canonicalizer (sorted keys, no extra whitespace). */
export function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error("Non-finite numbers are not valid in canonical Crystal JSON");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalize(item))).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
}

/** Deterministic SHA-256 hex digest over canonicalized Crystal content. */
export function crystalHash(crystal) {
  return crypto.createHash("sha256").update(canonicalize(crystal), "utf8").digest("hex");
}

const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function isWindowsReservedDeviceSegment(rawSeg) {
  const cleaned = rawSeg.replace(/[. ]+$/, "");
  const dotIdx = cleaned.indexOf(".");
  const stem = dotIdx === -1 ? cleaned : cleaned.slice(0, dotIdx);
  return WINDOWS_RESERVED_DEVICE_RE.test(stem);
}

export function isSafeRelativePath(p) {
  if (typeof p !== "string" || p.trim().length === 0 || p.includes("\0") || p.includes(":")) return false;
  if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.startsWith("\\") || p.startsWith("/")) return false;
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return !parts.some((seg) => seg === ".." || isWindowsReservedDeviceSegment(seg));
}

const MAX_INPUT_PATTERN_LEN = 256;

/**
 * Checks whether a user-supplied regex pattern is safe / RE2-compatible:
 * rejects lookarounds, backreferences, stacked quantifiers, nested quantifiers
 * (e.g. `((a)+)+$`), and quantified alternations (e.g. `(a|a)+$`).
 */
export function isSafeRegexPattern(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_INPUT_PATTERN_LEN) {
    return false;
  }

  let inCharClass = false;
  const groupStack = [];
  let prevWasQuantifier = false;

  const parseQuantifierAt = (idx) => {
    const ch = pattern[idx];
    if (ch === "+" || ch === "*") {
      const lazy = pattern[idx + 1] === "?" ? 1 : 0;
      return { length: 1 + lazy, repeating: true };
    }
    if (ch === "?") {
      const lazy = pattern[idx + 1] === "?" ? 1 : 0;
      return { length: 1 + lazy, repeating: false };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
      if (m) {
        const min = Number.parseInt(m[1], 10);
        const hasComma = m[0].includes(",");
        const maxStr = m[2];
        const max = !hasComma ? min : maxStr === "" ? Infinity : Number.parseInt(maxStr, 10);
        const lazy = pattern[idx + m[0].length] === "?" ? 1 : 0;
        const repeating = max > 1 || (hasComma && maxStr === "");
        return { length: m[0].length + lazy, repeating };
      }
    }
    return null;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (ch === "\\") {
      if (i + 1 >= pattern.length) return false;
      const next = pattern[i + 1];
      // Reject numeric (\1..\9) and named (\k<...>) backreferences outside character classes
      if (!inCharClass && (/[1-9]/.test(next) || next === "k")) {
        return false;
      }
      i++;
      prevWasQuantifier = false;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        prevWasQuantifier = false;
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const next2 = pattern.slice(i + 1, i + 4);
        // Reject lookahead (?= / (?! and lookbehind (?<= / (?<!
        if (
          next2.startsWith("?=") ||
          next2.startsWith("?!") ||
          next2.startsWith("?<=") ||
          next2.startsWith("?<!")
        ) {
          return false;
        }
      }
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      prevWasQuantifier = false;
      continue;
    }

    if (ch === "|") {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasAlternation = true;
      }
      prevWasQuantifier = false;
      continue;
    }

    if (ch === ")") {
      const closed = groupStack.pop();
      if (!closed) return false;
      const quant = parseQuantifierAt(i + 1);
      if (quant) {
        if (quant.repeating && (closed.hasQuantifier || closed.hasAlternation)) {
          return false;
        }
        i += quant.length;
        if (groupStack.length > 0 && (quant.repeating || closed.hasQuantifier)) {
          groupStack[groupStack.length - 1].hasQuantifier = true;
        }
        if (groupStack.length > 0 && closed.hasAlternation) {
          groupStack[groupStack.length - 1].hasAlternation = true;
        }
        prevWasQuantifier = true;
      } else {
        if (groupStack.length > 0 && closed.hasQuantifier) {
          groupStack[groupStack.length - 1].hasQuantifier = true;
        }
        if (groupStack.length > 0 && closed.hasAlternation) {
          groupStack[groupStack.length - 1].hasAlternation = true;
        }
        prevWasQuantifier = false;
      }
      continue;
    }

    const quant = parseQuantifierAt(i);
    if (quant) {
      if (prevWasQuantifier) {
        // Reject stacked quantifiers like a++ or a+*
        return false;
      }
      if (quant.repeating && groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
      i += quant.length - 1;
      prevWasQuantifier = true;
      continue;
    }

    prevWasQuantifier = false;
  }

  if (inCharClass || groupStack.length !== 0) return false;

  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

function compileSafeInputPattern(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_INPUT_PATTERN_LEN) {
    throw new Error(`pattern must be a non-empty string up to ${MAX_INPUT_PATTERN_LEN} chars`);
  }
  if (!isSafeRegexPattern(pattern)) {
    throw new Error("pattern uses unsupported or potentially backtracking regex syntax");
  }
  try {
    return new RegExp(`^(?:${pattern})$`);
  } catch (err) {
    throw new Error(`invalid pattern regex: ${err.message}`);
  }
}

function findProtoPollutionPaths(value, basePath = "") {
  const hits = [];
  const seen = new Set();
  function walk(node, curPath) {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], `${curPath}/${i}`);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === "__proto__") {
        hits.push(`${curPath}/__proto__`);
      }
      walk(node[key], `${curPath}/${key}`);
    }
  }
  walk(value, basePath);
  return hits;
}

/**
 * Compact strict validator for Crystal v0.2 documents.
 * @param {unknown} doc
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateCrystal(doc) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return { ok: false, errors: ["Crystal must be a JSON object"] };
  }
  for (const badPath of findProtoPollutionPaths(doc)) {
    errors.push(`forbidden __proto__ key at ${badPath}`);
  }

  if (doc.crystal !== CRYSTAL_VERSION) {
    errors.push(`crystal must be "${CRYSTAL_VERSION}"`);
  }
  if (typeof doc.name !== "string" || !NAME_RE.test(doc.name)) {
    errors.push("name must match ^[a-z0-9][a-z0-9-]{1,63}$");
  }
  if (typeof doc.description !== "string" || doc.description.trim().length === 0) {
    errors.push("description must be a non-empty string");
  }

  if (doc.source !== undefined && doc.source !== null) {
    if (!isPlainObject(doc.source)) {
      errors.push("source must be an object");
    } else {
      if (!isSafeRelativePath(doc.source.file)) {
        errors.push("source.file must be a safe relative path");
      }
      if (typeof doc.source.sha256 !== "string" || !SHA256_RE.test(doc.source.sha256)) {
        errors.push("source.sha256 must be a 64-char hex digest");
      }
      if (doc.source.lastWriteUtc !== undefined) {
        if (typeof doc.source.lastWriteUtc !== "string" || Number.isNaN(Date.parse(doc.source.lastWriteUtc))) {
          errors.push("source.lastWriteUtc must be a valid ISO-8601 timestamp string");
        }
      }
      if (doc.source.compiledUtc !== undefined) {
        if (typeof doc.source.compiledUtc !== "string" || Number.isNaN(Date.parse(doc.source.compiledUtc))) {
          errors.push("source.compiledUtc must be a valid ISO-8601 timestamp string");
        }
      }
    }
  }

  if (doc.triggers !== undefined) {
    if (!Array.isArray(doc.triggers) || doc.triggers.some((t) => typeof t !== "string" || t.trim().length === 0)) {
      errors.push("triggers must be an array of non-empty strings");
    }
  }

  if (doc.inputs !== undefined) {
    if (!isPlainObject(doc.inputs)) {
      errors.push("inputs must be an object");
    } else {
      for (const [key, spec] of Object.entries(doc.inputs)) {
        if (!IDENT_RE.test(key)) {
          errors.push(`inputs.${key} has an invalid identifier name`);
          continue;
        }
        if (!isPlainObject(spec)) {
          errors.push(`inputs.${key} must be an object`);
          continue;
        }
        if (!VALID_INPUT_TYPES.includes(spec.type)) {
          errors.push(`inputs.${key}.type must be one of ${VALID_INPUT_TYPES.join("|")}`);
        }
        if (spec.required !== undefined && typeof spec.required !== "boolean") {
          errors.push(`inputs.${key}.required must be a boolean`);
        }
        if (spec.type === "enum") {
          if (!Array.isArray(spec.values) || spec.values.length === 0 || spec.values.some((v) => typeof v !== "string")) {
            errors.push(`inputs.${key}.values must be a non-empty string array for enum`);
          }
        }
        if (spec.pattern !== undefined) {
          try {
            compileSafeInputPattern(spec.pattern);
          } catch (err) {
            errors.push(`inputs.${key}.pattern is invalid: ${err.message}`);
          }
        }
      }
    }
  }

  if (doc.checks !== undefined) {
    if (!Array.isArray(doc.checks)) {
      errors.push("checks must be an array");
    } else {
      doc.checks.forEach((chk, idx) => {
        if (!isPlainObject(chk)) {
          errors.push(`checks[${idx}] must be an object`);
          return;
        }
        const keys = Object.keys(chk).filter((k) => chk[k] !== undefined);
        if (keys.length !== 1) {
          errors.push(`checks[${idx}] must specify exactly one check (fileExists|dirExists|envSet)`);
          return;
        }
        const k = keys[0];
        if (k === "fileExists" || k === "dirExists") {
          if (!isSafeRelativePath(chk[k])) {
            errors.push(`checks[${idx}].${k} must be a safe relative path`);
          }
        } else if (k === "envSet") {
          if (typeof chk.envSet !== "string" || !ENV_NAME_RE.test(chk.envSet)) {
            errors.push(`checks[${idx}].envSet must be a valid environment variable name`);
          }
        } else {
          errors.push(`checks[${idx}] has unsupported check "${k}"`);
        }
      });
    }
  }

  if (doc.writes !== undefined && typeof doc.writes !== "boolean") {
    errors.push("writes must be a boolean");
  }
  if (doc.confirm !== undefined && typeof doc.confirm !== "boolean") {
    errors.push("confirm must be a boolean");
  }

  if (!isPlainObject(doc.code)) {
    errors.push("code must be an object with either steps or script");
  } else {
    const hasSteps = doc.code.steps !== undefined;
    const hasScript = doc.code.script !== undefined;
    if (hasSteps === hasScript) {
      errors.push("code must provide exactly one of steps or script");
    } else if (hasSteps) {
      if (!Array.isArray(doc.code.steps) || doc.code.steps.length === 0) {
        errors.push("code.steps must be a non-empty array");
      } else {
        doc.code.steps.forEach((step, idx) => {
          if (!isPlainObject(step)) {
            errors.push(`code.steps[${idx}] must be an object`);
            return;
          }
          if (!VALID_TOOLS.includes(step.tool)) {
            errors.push(`code.steps[${idx}].tool must be one of ${VALID_TOOLS.join("|")}`);
          }
          if (step.tool === "writeFile" && doc.writes !== true) {
            errors.push(`code.steps[${idx}] uses writeFile, so writes must be true`);
          }
          if (step.args !== undefined && !isPlainObject(step.args)) {
            errors.push(`code.steps[${idx}].args must be an object`);
          }
          if (step.saveAs !== undefined && (typeof step.saveAs !== "string" || !IDENT_RE.test(step.saveAs))) {
            errors.push(`code.steps[${idx}].saveAs must be a valid identifier`);
          }
          if (step.expect !== undefined) {
            if (!isPlainObject(step.expect)) {
              errors.push(`code.steps[${idx}].expect must be an object`);
            } else {
              if (step.expect.exitCode !== undefined && typeof step.expect.exitCode !== "number") {
                errors.push(`code.steps[${idx}].expect.exitCode must be a number`);
              }
              if (step.expect.contains !== undefined && typeof step.expect.contains !== "string") {
                errors.push(`code.steps[${idx}].expect.contains must be a string`);
              }
              if (step.expect.notContains !== undefined && typeof step.expect.notContains !== "string") {
                errors.push(`code.steps[${idx}].expect.notContains must be a string`);
              }
            }
          }
        });
      }
    } else if (typeof doc.code.script !== "string" || doc.code.script.trim().length === 0) {
      errors.push("code.script must be a non-empty string");
    }
  }

  // Zero-Secret enforcement across the entire Crystal document.
  const secretHits = scanValueForSecrets(doc);
  for (const hit of secretHits) {
    errors.push(`secret detected at ${hit.path} (${hit.rule})`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Validate and apply defaults to runtime inputs against `crystal.inputs`.
 */
export function validateInputs(crystal, rawInputs = {}) {
  const errors = [];
  if (rawInputs !== undefined && rawInputs !== null && !isPlainObject(rawInputs)) {
    return { ok: false, errors: ["inputs must be an object"], values: {} };
  }
  const provided = rawInputs ?? {};
  const schema = crystal.inputs ?? {};
  const values = {};

  for (const key of Object.keys(provided)) {
    if (!Object.prototype.hasOwnProperty.call(schema, key)) {
      errors.push(`unknown input "${key}"`);
    }
  }

  for (const [key, spec] of Object.entries(schema)) {
    let val = Object.prototype.hasOwnProperty.call(provided, key) ? provided[key] : spec.default;
    if (val === undefined || val === null) {
      if (spec.required) {
        errors.push(`missing required input "${key}"`);
      }
      continue;
    }

    switch (spec.type) {
      case "path":
        if (
          typeof val !== "string" ||
          !isSafeRelativePath(val) ||
          /\s/.test(val) ||
          val.startsWith("-")
        ) {
          errors.push(`input "${key}" must be a safe relative path without whitespace or leading "-"`);
        }
        break;
      case "string":
        if (typeof val !== "string") errors.push(`input "${key}" must be a string`);
        break;
      case "number":
        if (typeof val !== "number" || !Number.isFinite(val)) errors.push(`input "${key}" must be a finite number`);
        break;
      case "boolean":
        if (typeof val !== "boolean") errors.push(`input "${key}" must be a boolean`);
        break;
      case "enum":
        if (typeof val !== "string" || !spec.values.includes(val)) {
          errors.push(`input "${key}" must be one of [${spec.values.join(", ")}]`);
        }
        break;
    }
    if (typeof spec.pattern === "string" && typeof val === "string") {
      try {
        const re = compileSafeInputPattern(spec.pattern);
        if (!re.test(val)) {
          errors.push(`input "${key}" does not match required pattern`);
        }
      } catch (err) {
        errors.push(`input "${key}" has invalid pattern: ${err.message}`);
      }
    }
    values[key] = val;
  }

  const secretHits = scanValueForSecrets(values);
  for (const hit of secretHits) {
    errors.push(`secret detected in input ${hit.path} (${hit.rule})`);
  }

  return { ok: errors.length === 0, errors, values };
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const TRANSIENT_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOENT"]);

function syncSleepMs(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

/** Atomic JSON write via temp file + rename (with bounded retry for transient Windows NTFS locks). */
export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    const maxAttempts = 25;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        if (!err || !TRANSIENT_FS_CODES.has(err.code) || attempt === maxAttempts - 1) {
          throw err;
        }
        const delayMs = Math.min(40, 5 + attempt * 2) + Math.floor(Math.random() * 6);
        syncSleepMs(delayMs);
      }
    }
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup failure */ }
    throw err;
  }
}

export function saveCrystal(filePath, crystal) {
  const check = validateCrystal(crystal);
  if (!check.ok) {
    throw new Error(`Invalid Crystal: ${check.errors.join("; ")}`);
  }
  atomicWriteJson(filePath, crystal);
  return crystalHash(crystal);
}

export function loadCrystal(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const doc = JSON.parse(raw);
  const check = validateCrystal(doc);
  if (!check.ok) {
    throw new Error(`Invalid Crystal at ${filePath}: ${check.errors.join("; ")}`);
  }
  return doc;
}

/** Local approval pinning store (.crystals/approvals.json) keyed by Crystal name + exact SHA-256. */
export class ApprovalStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.filePath = path.join(stateDir, "approvals.json");
  }

  _withLock(fn) {
    fs.mkdirSync(this.stateDir, { recursive: true });
    const lockPath = `${this.filePath}.lock`;
    const maxAttempts = 150;
    const staleMs = 10_000;
    let fd = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        fd = fs.openSync(lockPath, "wx", 0o600);
        try {
          fs.writeSync(fd, `${process.pid}\n`);
        } catch { /* best-effort metadata */ }
        fs.closeSync(fd);
        fd = null;
        break;
      } catch (err) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
          fd = null;
        }
        if (!err || (err.code !== "EEXIST" && !TRANSIENT_FS_CODES.has(err.code))) {
          throw err;
        }
        if (err.code === "EEXIST") {
          try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs > staleMs) {
              try { fs.unlinkSync(lockPath); } catch { /* ignore race */ }
              continue;
            }
          } catch { /* lock already released */ }
        }
        if (attempt === maxAttempts - 1) {
          throw new Error(`Timed out acquiring approval store lock: ${lockPath}`);
        }
        const delayMs = Math.min(20, 5 + Math.floor(attempt / 4)) + Math.floor(Math.random() * 6);
        syncSleepMs(delayMs);
      }
    }

    try {
      return fn();
    } finally {
      for (let u = 0; u < 5; u++) {
        try {
          fs.unlinkSync(lockPath);
          break;
        } catch (err) {
          if (err && err.code === "ENOENT") break;
          if (u < 4) syncSleepMs(5);
        }
      }
    }
  }

  _read() {
    const maxAttempts = 20;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (!fs.existsSync(this.filePath)) return { version: 1, approvals: {} };
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        if (!isPlainObject(parsed) || !isPlainObject(parsed.approvals)) {
          return { version: 1, approvals: {} };
        }
        return parsed;
      } catch (err) {
        const isTransient =
          err instanceof SyntaxError ||
          (err && TRANSIENT_FS_CODES.has(err.code));
        if (!isTransient || attempt === maxAttempts - 1) {
          throw err;
        }
        const delayMs = Math.min(20, 4 + attempt * 2) + Math.floor(Math.random() * 5);
        syncSleepMs(delayMs);
      }
    }
    return { version: 1, approvals: {} };
  }

  get(name) {
    return this._read().approvals[name] ?? null;
  }

  list() {
    return { ...this._read().approvals };
  }

  isApproved(name, hash) {
    const entry = this.get(name);
    return Boolean(entry && typeof entry.hash === "string" && entry.hash === hash);
  }

  approve(crystal) {
    const check = validateCrystal(crystal);
    if (!check.ok) {
      throw new Error(`Cannot approve invalid Crystal: ${check.errors.join("; ")}`);
    }
    const hash = crystalHash(crystal);
    return this._withLock(() => {
      const data = this._read();
      data.approvals[crystal.name] = {
        hash,
        writes: Boolean(crystal.writes),
        confirm: Boolean(crystal.confirm),
        sourceSha256: crystal.source?.sha256 ?? null,
        approvedAt: new Date().toISOString()
      };
      atomicWriteJson(this.filePath, data);
      return data.approvals[crystal.name];
    });
  }

  revoke(name) {
    return this._withLock(() => {
      const data = this._read();
      if (!Object.prototype.hasOwnProperty.call(data.approvals, name)) return false;
      delete data.approvals[name];
      atomicWriteJson(this.filePath, data);
      return true;
    });
  }
}

/** Local write-ahead lock store (.crystals/locks/<name>.lock) preventing duplicate blind retries. */
export class WriteLockStore {
  constructor(stateDir) {
    this.locksDir = path.join(stateDir, "locks");
  }

  _lockPath(name) {
    if (typeof name !== "string" || !NAME_RE.test(name)) {
      throw new Error(`Invalid lock name: ${String(name)}`);
    }
    return path.join(this.locksDir, `${name}.lock`);
  }

  get(name) {
    const p = this._lockPath(name);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return { raw: true, lockPath: p };
    }
  }

  acquire(name, info = {}) {
    fs.mkdirSync(this.locksDir, { recursive: true });
    const p = this._lockPath(name);
    const record = {
      name,
      acquiredAt: new Date().toISOString(),
      pid: process.pid,
      ...info
    };
    try {
      fs.writeFileSync(p, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      return { acquired: true, lock: record };
    } catch (err) {
      if (err && err.code === "EEXIST") {
        return { acquired: false, existing: this.get(name) };
      }
      throw err;
    }
  }

  release(name) {
    const p = this._lockPath(name);
    try {
      fs.unlinkSync(p);
      return true;
    } catch (err) {
      if (err && err.code === "ENOENT") return false;
      throw err;
    }
  }
}
