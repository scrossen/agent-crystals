import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  ApprovalStore,
  WriteLockStore,
  crystalHash,
  scrubSecrets,
  scrubValue,
  validateCrystal,
  validateInputs
} from "./crystal.mjs";

const execFileAsync = promisify(execFile);
const realpathNative = fs.realpathSync.native ?? fs.realpathSync;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_READ_FILE_BYTES = 1024 * 1024;
const MAX_LOG_ENTRY_BYTES = 4 * 1024;
const MAX_TOTAL_LOG_BYTES = 64 * 1024;
const MAX_RPC_CALLS = 200;

const BLOCKED_SEGMENTS = [/^\.git$/i, /^\.env(?:$|\.)/i, /^\.crystals$/i];
const SHELL_METACHAR_RE = /(?:;|&&|\|\||\||`|\$\(|>|<|\r|\n|\0)/;
const BLOCKED_SHELLS = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh",
  "cmd", "powershell", "pwsh", "wsl", "osascript", "wscript", "cscript", "mshta", "rundll32",
  "env", "sudo", "su", "doas", "xargs", "nohup", "setsid", "chroot", "runas", "start", "explorer",
  "awk", "gawk", "mawk", "nawk"
]);
const VERSIONED_SHELL_RE = /^(?:pwsh|powershell|bash|zsh|sh|ksh|csh|tcsh)\d/i;
const INTERPRETER_RE = /^(?:python(?:\d+(?:\.\d+)*)?|py|node(?:js)?(?:\d+(?:\.\d+)*)?|deno|bun|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|lua(?:\d+(?:\.\d+)*)?|pwsh(?:\d+(?:\.\d+)*)?|powershell(?:\d+(?:\.\d+)*)?)$/i;
const PYTHON_RE = /^(?:python(?:\d+(?:\.\d+)*)?|py)$/i;
const SAFE_PYTHON_MODULES = new Set(["py_compile", "json.tool", "unittest", "pytest"]);
const READONLY_EXEC_CMDS = new Set(["echo", "pwd", "which", "where"]);
const VERSION_QUERY_CMDS = new Set([
  "node", "nodejs", "python", "python3", "py", "npm", "pnpm", "yarn",
  "deno", "bun", "ruby", "perl", "php", "go", "cargo", "rustc", "java", "dotnet", "pytest", "git"
]);
const BLOCKED_FIND_FLAGS = new Set([
  "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprint0", "-fprintf"
]);
const BLOCKED_INTERPRETER_LONG_FLAGS = new Set([
  "--eval", "--print", "--require", "--import", "--loader", "--experimental-loader",
  "--env-file", "--env-file-if-exists", "--inspect", "--inspect-brk", "--inspect-port",
  "--command", "--encodedcommand", "--run", "--module"
]);
const BLOCKED_INTERPRETER_SHORT_RE = /^-(?:[epcri]|-[epcri]|[A-Za-z]*[epcri])/;
const READONLY_GIT_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "describe", "shortlog", "rev-list"
]);
const ALWAYS_BLOCKED_GIT_SUBCOMMANDS = new Set(["config", "clone", "submodule", "alias"]);
const BLOCKED_GIT_FLAGS = new Set([
  "--config-env", "--upload-pack", "--receive-pack", "--exec", "--exec-path",
  "--ext-diff", "--git-dir", "--work-tree", "--namespace", "--textconv",
  "--output", "--no-index", "--help", "-h", "--paginate", "-p"
]);
const ALLOWED_CHILD_ENV_KEYS = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC",
  "HOME", "USERPROFILE", "LANG", "LC_ALL", "TERM", "TEMP", "TMP", "TMPDIR"
]);

function normalizeForCompare(p) {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isWithinRoot(rootReal, targetReal) {
  const rootCmp = normalizeForCompare(rootReal);
  const targetCmp = normalizeForCompare(targetReal);
  if (targetCmp === rootCmp) return true;
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : rootCmp + path.sep;
  return targetCmp.startsWith(prefix);
}

const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function isWindowsReservedDeviceSegment(rawSeg) {
  const cleaned = rawSeg.replace(/[. ]+$/, "");
  const dotIdx = cleaned.indexOf(".");
  const stem = dotIdx === -1 ? cleaned : cleaned.slice(0, dotIdx);
  return WINDOWS_RESERVED_DEVICE_RE.test(stem);
}

function hasBlockedSegment(relPath) {
  const segs = relPath.split(/[\\/]+/).filter(Boolean);
  return segs.some((rawSeg) => {
    const seg = rawSeg.replace(/[. ]+$/, "");
    if (isWindowsReservedDeviceSegment(rawSeg)) return true;
    return BLOCKED_SEGMENTS.some((re) => re.test(rawSeg) || re.test(seg));
  });
}

/**
 * Resolve a relative path strictly inside `workspaceRoot` with realpath + symlink + sensitive-path confinement.
 * @param {string} workspaceRoot
 * @param {string} relPath
 * @param {{ forWrite?: boolean, allowRoot?: boolean }} [opts]
 * @returns {{ absPath: string, relPath: string }}
 */
export function resolveConfinedPath(workspaceRoot, relPath, { forWrite = false, allowRoot = false } = {}) {
  if (typeof workspaceRoot !== "string" || workspaceRoot.length === 0) {
    throw new Error("workspaceRoot is required");
  }
  if (typeof relPath !== "string" || relPath.includes("\0")) {
    throw new Error("Invalid path");
  }
  const trimmed = relPath.trim();
  if (trimmed.length === 0) {
    if (!allowRoot) throw new Error("Path must not be empty");
  } else if (
    path.isAbsolute(trimmed) ||
    trimmed.includes(":") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    throw new Error(`Absolute paths or drive/stream qualifiers are forbidden: ${relPath}`);
  }

  const rootReal = realpathNative(workspaceRoot);
  const candidate = trimmed.length === 0 || trimmed === "." ? rootReal : path.resolve(rootReal, trimmed);

  if (!isWithinRoot(rootReal, candidate)) {
    throw new Error(`Path escapes workspace root: ${relPath}`);
  }
  const lexRel = path.relative(rootReal, candidate);
  if (lexRel.startsWith("..") || path.isAbsolute(lexRel)) {
    throw new Error(`Path traversal forbidden: ${relPath}`);
  }
  if (hasBlockedSegment(trimmed) || hasBlockedSegment(lexRel)) {
    throw new Error(`Access to sensitive path is blocked: ${relPath}`);
  }

  // Walk existing components to block symlinks pointing outside root (and all symlinks on write).
  const parts = lexRel ? lexRel.split(path.sep).filter(Boolean) : [];
  let cur = rootReal;
  for (const part of parts) {
    cur = path.join(cur, part);
    let stat;
    try {
      stat = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        if (!forWrite) break;
        continue;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      if (forWrite) {
        throw new Error(`Writing through symlink is blocked: ${relPath}`);
      }
      const resolvedLink = realpathNative(cur);
      if (!isWithinRoot(rootReal, resolvedLink)) {
        throw new Error(`Symlink escapes workspace root: ${relPath}`);
      }
      const resolvedRel = path.relative(rootReal, resolvedLink);
      if (hasBlockedSegment(resolvedRel)) {
        throw new Error(`Symlink targets sensitive path: ${relPath}`);
      }
    }
  }

  if (fs.existsSync(candidate)) {
    const realTarget = realpathNative(candidate);
    if (!isWithinRoot(rootReal, realTarget)) {
      throw new Error(`Resolved path escapes workspace root: ${relPath}`);
    }
    const realRel = path.relative(rootReal, realTarget);
    if (hasBlockedSegment(realRel)) {
      throw new Error(`Resolved path targets sensitive location: ${relPath}`);
    }
    return { absPath: realTarget, relPath: realRel.split(path.sep).join("/") || "." };
  }

  if (forWrite) {
    // Verify nearest existing ancestor resolves inside rootReal and not under a blocked segment.
    let ancestor = path.dirname(candidate);
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const ancestorReal = realpathNative(ancestor);
    if (!isWithinRoot(rootReal, ancestorReal)) {
      throw new Error(`Write target ancestor escapes workspace root: ${relPath}`);
    }
    const ancestorRel = path.relative(rootReal, ancestorReal);
    if (hasBlockedSegment(ancestorRel)) {
      throw new Error(`Write target ancestor targets sensitive location: ${relPath}`);
    }
  }

  return { absPath: candidate, relPath: lexRel.split(path.sep).join("/") || "." };
}

function normalizeCmdName(cmd) {
  const base = path.basename(cmd).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com)$/i, "");
}

function tokenizeExecCommandString(commandStr) {
  if (typeof commandStr !== "string" || commandStr.trim().length === 0) {
    throw new Error("exec requires a non-empty command string");
  }
  if (SHELL_METACHAR_RE.test(commandStr)) {
    throw new Error("Shell metacharacters or chaining are blocked in exec command");
  }
  const tokens = [];
  let cur = "";
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < commandStr.length; i++) {
    const ch = commandStr[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < commandStr.length && (commandStr[i + 1] === '"' || commandStr[i + 1] === "\\")) {
        cur += commandStr[++i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (quote) {
    throw new Error("Unclosed quote in exec command");
  }
  if (hasToken) tokens.push(cur);
  if (tokens.length === 0) {
    throw new Error("exec requires a non-empty command string");
  }
  return { cmd: tokens[0], args: tokens.slice(1) };
}

function isReadOnlyExecAllowed(base, args) {
  if (READONLY_EXEC_CMDS.has(base)) return true;
  if (
    args.length === 1 &&
    args[0] === "--version" &&
    (VERSION_QUERY_CMDS.has(base) || PYTHON_RE.test(base) || /^node(?:js)?\d/i.test(base))
  ) {
    return true;
  }
  if (PYTHON_RE.test(base)) {
    let idx = 0;
    if (args[idx] === "-B") idx++;
    if (args[idx] === "-m" && typeof args[idx + 1] === "string" && SAFE_PYTHON_MODULES.has(args[idx + 1])) {
      const mod = args[idx + 1];
      if (mod === "json.tool") {
        // python -m json.tool [infile [outfile]]: a 2nd positional arg writes outfile to disk.
        const modArgs = args.slice(idx + 2);
        let positional = 0;
        for (let j = 0; j < modArgs.length; j++) {
          const a = modArgs[j];
          if (a === "--") {
            positional += modArgs.length - j - 1;
            break;
          }
          if (a.startsWith("-") && a.length > 1) {
            const flag = a.split("=")[0].toLowerCase();
            if (flag === "-o" || flag === "--output" || flag === "--outfile") {
              return false;
            }
            if (flag === "--indent" && !a.includes("=")) {
              j++;
            }
            continue;
          }
          positional++;
        }
        if (positional > 1) return false;
      }
      return true;
    }
  }
  return false;
}

function validatePathLikeToken(val, workspaceRoot, label = "exec") {
  if (typeof val !== "string" || val.length === 0) return;
  if (/^https?:\/\//i.test(val)) return;
  if (
    path.isAbsolute(val) ||
    /^[A-Za-z]:/.test(val) ||
    val.startsWith("/") ||
    val.startsWith("\\")
  ) {
    throw new Error(`Absolute or drive-qualified path is blocked in ${label} args: ${val}`);
  }
  const segs = val.split(/[\\/]+/);
  if (segs.some((s) => s === "..")) {
    throw new Error(`Path traversal ("..") is blocked in ${label} args`);
  }
  if (hasBlockedSegment(val)) {
    throw new Error(`Sensitive path is blocked in ${label} args`);
  }
  if (workspaceRoot) {
    let existsOnDisk = false;
    try {
      fs.lstatSync(path.join(workspaceRoot, val));
      existsOnDisk = true;
    } catch {
      existsOnDisk = false;
    }
    if (existsOnDisk || /[\\/]/.test(val) || val.includes(".") || val.includes(":")) {
      resolveConfinedPath(workspaceRoot, val, { forWrite: false, allowRoot: true });
    }
  }
}

function validateExecArgToken(arg, workspaceRoot) {
  if (SHELL_METACHAR_RE.test(arg)) {
    throw new Error("Shell metacharacters or chaining are blocked in exec args");
  }
  const eqIdx = arg.indexOf("=");
  if (arg.startsWith("-")) {
    if (eqIdx !== -1) {
      const rhs = arg.slice(eqIdx + 1);
      if (rhs.length > 0) validatePathLikeToken(rhs, workspaceRoot, "exec");
    } else if (!arg.startsWith("--") && arg.length > 2) {
      // Catch attached short-flag paths like -f.env or -I../secret.
      const attached = arg.slice(2);
      if (attached.split(/[\\/]+/).some((s) => s === "..") || hasBlockedSegment(attached)) {
        throw new Error("Sensitive or traversal path in short flag is blocked in exec args");
      }
      if (path.isAbsolute(attached) || /^[A-Za-z]:/.test(attached) || attached.startsWith("/") || attached.startsWith("\\")) {
        throw new Error("Absolute path in short flag is blocked in exec args");
      }
    }
    return;
  }
  validatePathLikeToken(arg, workspaceRoot, "exec");
  if (eqIdx !== -1) {
    const rhs = arg.slice(eqIdx + 1);
    if (rhs.length > 0) validatePathLikeToken(rhs, workspaceRoot, "exec");
  }
}

function resolveExecutableFromPath(cmd, workspaceRoot, cwd) {
  const rootReal = realpathNative(workspaceRoot);
  const cwdReal = cwd ? realpathNative(cwd) : rootReal;
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const dirs = pathEnv.split(path.delimiter);
  const isWin = process.platform === "win32";
  const hasWinExt = isWin && /\.(?:exe|com)$/i.test(cmd);
  const candidateNames = isWin
    ? (hasWinExt ? [cmd] : [`${cmd}.exe`, `${cmd}.com`, cmd])
    : [cmd];

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || dir === "." || !path.isAbsolute(dir)) continue;
    let dirReal;
    try {
      dirReal = realpathNative(dir);
    } catch {
      continue;
    }
    if (isWithinRoot(rootReal, dirReal) || isWithinRoot(cwdReal, dirReal)) continue;

    for (const name of candidateNames) {
      if (/\.(?:cmd|bat|vbs|js|wsh|msc)$/i.test(name)) continue;
      const candidate = path.join(dirReal, name);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        const candReal = realpathNative(candidate);
        if (isWithinRoot(rootReal, candReal) || isWithinRoot(cwdReal, candReal)) continue;
        return candReal;
      } catch {
        continue;
      }
    }
  }

  if (normalizeCmdName(cmd) === "node" && process.execPath) {
    try {
      const nodeReal = realpathNative(process.execPath);
      if (!isWithinRoot(rootReal, nodeReal) && !isWithinRoot(cwdReal, nodeReal)) {
        return nodeReal;
      }
    } catch { /* ignore */ }
  }
  throw new Error(`Executable "${cmd}" not found in safe PATH (workspace/CWD binaries are excluded)`);
}

/** Validate exec command + args against shell injection, dangerous flags, confinement, and writes policy. */
export function validateExecArgs(cmd, args = [], { writes = false, workspaceRoot = null } = {}) {
  if (typeof cmd !== "string" || cmd.trim().length === 0) {
    throw new Error("exec requires a non-empty cmd string");
  }
  if (SHELL_METACHAR_RE.test(cmd) || /\s/.test(cmd)) {
    throw new Error(`Unsafe exec command: ${cmd}`);
  }
  if (/[\\/:]/.test(cmd)) {
    throw new Error(`Path-qualified binaries are blocked in exec: ${cmd}`);
  }
  if (/\.(?:cmd|bat)$/i.test(cmd)) {
    throw new Error(`Shell batch scripts are blocked: ${cmd}`);
  }
  const base = normalizeCmdName(cmd);
  if (BLOCKED_SHELLS.has(base) || VERSIONED_SHELL_RE.test(base)) {
    throw new Error(`Shell or unsafe command execution is blocked: ${cmd}`);
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
    throw new Error("exec args must be an array of strings");
  }
  if (base === "git") {
    validateGitArgs(args, writes, workspaceRoot);
    return;
  }
  for (const arg of args) {
    validateExecArgToken(arg, workspaceRoot);
  }
  if (INTERPRETER_RE.test(base)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const flag = arg.split("=")[0].toLowerCase();
      if (BLOCKED_INTERPRETER_LONG_FLAGS.has(flag) || BLOCKED_INTERPRETER_SHORT_RE.test(arg)) {
        throw new Error(`Inline or privileged interpreter flag "${flag}" is blocked for ${base}`);
      }
      if (/^perl/i.test(base) && /^-E/.test(arg)) {
        throw new Error(`Inline interpreter flag "-E" is blocked for ${base}`);
      }
      if (PYTHON_RE.test(base)) {
        const mCluster = /^-[A-Za-z]*m(.*)$/.exec(arg);
        if (mCluster) {
          const mod = mCluster[1].length > 0 ? mCluster[1] : args[i + 1];
          if (!mod || !SAFE_PYTHON_MODULES.has(mod)) {
            throw new Error(`Python module "${mod ?? "(missing)"}" is blocked in exec`);
          }
        }
      }
    }
    if (base === "deno") {
      const firstPos = args.find((a) => !a.startsWith("-"));
      if (firstPos === "eval" || firstPos === "repl") {
        throw new Error(`Deno subcommand "${firstPos}" is blocked in exec`);
      }
    }
  }
  if (base === "find") {
    for (const arg of args) {
      if (BLOCKED_FIND_FLAGS.has(arg.toLowerCase())) {
        throw new Error(`Dangerous find flag "${arg}" is blocked in exec`);
      }
    }
  }
  if (!writes && !isReadOnlyExecAllowed(base, args)) {
    throw new Error(`writes_required: exec command "${cmd}" is not on the read-only allowlist and requires writes: true`);
  }
}

function validateGitArgs(args, allowWrites, workspaceRoot = null) {
  if (!Array.isArray(args) || args.length === 0 || args.some((a) => typeof a !== "string")) {
    throw new Error("git requires a non-empty string array of args");
  }
  let subcommandIdx = -1;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (SHELL_METACHAR_RE.test(arg)) {
      throw new Error("Shell metacharacters are blocked in git args");
    }
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      const flag = arg.split("=")[0];
      if (BLOCKED_GIT_FLAGS.has(flag) || /^-c/i.test(arg)) {
        throw new Error(`Dangerous git flag "${flag}" is blocked`);
      }
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const rhs = arg.slice(eqIdx + 1);
        if (rhs.length > 0 && (rhs.split(/[\\/]+/).some((s) => s === "..") || hasBlockedSegment(rhs))) {
          throw new Error(`Sensitive or traversal path in git flag "${flag}" is blocked`);
        }
      }
      continue;
    }
    if (subcommandIdx === -1 && !afterDoubleDash) {
      subcommandIdx = i;
      continue;
    }
    // Validate non-flag pathspec arguments (including git rev:path syntax).
    const colonIdx = arg.indexOf(":");
    if (colonIdx > 0 && /^[A-Za-z0-9_~^./-]+$/.test(arg.slice(0, colonIdx)) && !/^[A-Za-z]:/.test(arg)) {
      const pathPart = arg.slice(colonIdx + 1);
      if (pathPart.length > 0) {
        validatePathLikeToken(pathPart, workspaceRoot, "git");
      }
    } else if (afterDoubleDash) {
      validatePathLikeToken(arg, workspaceRoot, "git");
    } else if (
      arg.split(/[\\/]+/).some((s) => s === "..") ||
      hasBlockedSegment(arg) ||
      path.isAbsolute(arg) ||
      /^[A-Za-z]:/.test(arg) ||
      arg.startsWith("/") ||
      arg.startsWith("\\")
    ) {
      validatePathLikeToken(arg, workspaceRoot, "git");
    } else if (workspaceRoot) {
      let existsOnDisk = false;
      try {
        fs.lstatSync(path.join(workspaceRoot, arg));
        existsOnDisk = true;
      } catch {
        existsOnDisk = false;
      }
      if (existsOnDisk || /[\\/]/.test(arg) || (arg.includes(".") && !arg.includes(".."))) {
        resolveConfinedPath(workspaceRoot, arg, { forWrite: false, allowRoot: true });
      }
    }
  }
  if (subcommandIdx === -1) throw new Error("git requires a subcommand");
  const subcommand = args[subcommandIdx];
  if (ALWAYS_BLOCKED_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(`Git subcommand "${subcommand}" is blocked`);
  }
  if (!allowWrites && !READONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(`Mutating git subcommand "${subcommand}" requires writes: true`);
  }
}

function sanitizedChildEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (!ALLOWED_CHILD_ENV_KEYS.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

function resolveTemplatePath(obj, dotPath) {
  const parts = dotPath.split(".");
  let cur = obj;
  for (const part of parts) {
    if (part === "__proto__" || part === "constructor" || part === "prototype") {
      throw new Error(`Forbidden template property: ${part}`);
    }
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function interpolateValue(val, scope) {
  if (typeof val === "string") {
    const exactMatch = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/.exec(val);
    if (exactMatch) {
      const resolved = resolveFromScope(exactMatch[1], scope);
      return resolved === undefined || resolved === null ? "" : resolved;
    }
    return val.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, expr) => {
      const resolved = resolveFromScope(expr, scope);
      if (resolved === undefined || resolved === null) return "";
      return typeof resolved === "object" ? JSON.stringify(resolved) : String(resolved);
    });
  }
  if (Array.isArray(val)) return val.map((item) => interpolateValue(item, scope));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === "__proto__") continue;
      Object.defineProperty(out, k, {
        value: interpolateValue(v, scope),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  }
  return val;
}

function resolveFromScope(expr, scope) {
  const direct = resolveTemplatePath(scope, expr);
  if (direct !== undefined) return direct;
  if (!expr.includes(".")) {
    const fromInputs = resolveTemplatePath(scope.inputs, expr);
    if (fromInputs !== undefined) return fromInputs;
  }
  return undefined;
}

function createWorkspaceTools({ workspaceRoot, writes, allowExec, timeoutMs, deadline, usedSecrets, onToolRun }) {
  function remainingTimeout() {
    const rem = deadline - Date.now();
    if (rem <= 0) throw new Error("Crystal execution timed out");
    return Math.min(timeoutMs, rem);
  }

  return {
    async readFile(arg) {
      onToolRun();
      const rel = typeof arg === "string" ? arg : arg?.path;
      const { absPath, relPath } = resolveConfinedPath(workspaceRoot, rel, { forWrite: false });
      const st = fs.statSync(absPath);
      if (!st.isFile()) {
        throw new Error(`readFile target is not a regular file: ${relPath}`);
      }
      if (st.size > MAX_READ_FILE_BYTES) {
        throw new Error(`readFile exceeds max size (${MAX_READ_FILE_BYTES} bytes): ${relPath}`);
      }
      const content = fs.readFileSync(absPath, "utf8");
      return { path: relPath, content: scrubSecrets(content, usedSecrets) };
    },

    async listFiles(arg = ".") {
      onToolRun();
      const rel = typeof arg === "string" ? arg : (arg?.path ?? ".");
      const { absPath, relPath } = resolveConfinedPath(workspaceRoot, rel, { forWrite: false, allowRoot: true });
      const entries = fs.readdirSync(absPath, { withFileTypes: true })
        .filter((e) => !BLOCKED_SEGMENTS.some((re) => re.test(e.name)))
        .map((e) => ({
          name: e.name,
          type: e.isDirectory() ? "dir" : e.isSymbolicLink() ? "symlink" : "file"
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return { path: relPath, entries };
    },

    async writeFile(arg) {
      onToolRun();
      if (!writes) {
        throw new Error("writeFile is forbidden when crystal.writes is false");
      }
      if (!arg || typeof arg !== "object") {
        throw new Error("writeFile expects { path, content }");
      }
      const { absPath, relPath } = resolveConfinedPath(workspaceRoot, arg.path, { forWrite: true });
      if (typeof arg.content !== "string") {
        throw new Error("writeFile requires string content");
      }
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, arg.content, "utf8");
      return { path: relPath, bytes: Buffer.byteLength(arg.content, "utf8") };
    },

    async exec(arg) {
      onToolRun();
      if (allowExec !== true) {
        throw new Error("exec is disabled (pass allowExec: true to permit command execution)");
      }
      if (!arg || typeof arg !== "object") {
        throw new Error("exec expects { cmd, args?, cwd? }");
      }
      let cmd = arg.cmd;
      let args = arg.args;
      if (cmd !== undefined && arg.command !== undefined) {
        throw new Error("exec cannot specify both cmd and command");
      }
      if (cmd === undefined && typeof arg.command === "string") {
        if (args !== undefined) {
          throw new Error("exec cannot specify both command string and args array");
        }
        const parsed = tokenizeExecCommandString(arg.command);
        cmd = parsed.cmd;
        args = parsed.args;
      } else {
        args = args ?? [];
      }
      validateExecArgs(cmd, args, { writes, workspaceRoot });
      const cwd = arg.cwd
        ? resolveConfinedPath(workspaceRoot, arg.cwd, { forWrite: false, allowRoot: true }).absPath
        : realpathNative(workspaceRoot);
      if (normalizeCmdName(cmd) === "echo") {
        return {
          exitCode: 0,
          stdout: scrubSecrets(`${args.join(" ")}\n`, usedSecrets),
          stderr: ""
        };
      }
      const resolvedCmd = resolveExecutableFromPath(cmd, workspaceRoot, cwd);
      try {
        const { stdout, stderr } = await execFileAsync(resolvedCmd, args, {
          cwd,
          shell: false,
          timeout: remainingTimeout(),
          maxBuffer: MAX_OUTPUT_BYTES,
          env: sanitizedChildEnv(),
          windowsHide: true
        });
        return {
          exitCode: 0,
          stdout: scrubSecrets(stdout, usedSecrets),
          stderr: scrubSecrets(stderr, usedSecrets)
        };
      } catch (err) {
        if (err && (err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT")) {
          const timeoutErr = new Error("exec timed out");
          timeoutErr.code = "CRYSTAL_TIMEOUT";
          throw timeoutErr;
        }
        if (err && typeof err.code === "number") {
          return {
            exitCode: err.code,
            stdout: scrubSecrets(String(err.stdout ?? ""), usedSecrets),
            stderr: scrubSecrets(String(err.stderr ?? ""), usedSecrets)
          };
        }
        throw err;
      }
    },

    async git(arg) {
      onToolRun();
      const args = Array.isArray(arg) ? arg : arg?.args;
      validateGitArgs(args, writes, workspaceRoot);
      const cwd = realpathNative(workspaceRoot);
      const gitBin = resolveExecutableFromPath("git", workspaceRoot, cwd);
      try {
        const { stdout, stderr } = await execFileAsync(gitBin, args, {
          cwd,
          shell: false,
          timeout: remainingTimeout(),
          maxBuffer: MAX_OUTPUT_BYTES,
          env: sanitizedChildEnv(),
          windowsHide: true
        });
        return {
          exitCode: 0,
          stdout: scrubSecrets(stdout, usedSecrets),
          stderr: scrubSecrets(stderr, usedSecrets)
        };
      } catch (err) {
        if (err && (err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT")) {
          const timeoutErr = new Error("git timed out");
          timeoutErr.code = "CRYSTAL_TIMEOUT";
          throw timeoutErr;
        }
        if (err && typeof err.code === "number") {
          return {
            exitCode: err.code,
            stdout: scrubSecrets(String(err.stdout ?? ""), usedSecrets),
            stderr: scrubSecrets(String(err.stderr ?? ""), usedSecrets)
          };
        }
        throw err;
      }
    }
  };
}

/**
 * Isolated child process worker source.
 * Runs under `node --permission --disallow-code-generation-from-strings`:
 * - Zero fs read/write, zero child_process, zero worker_threads.
 * - Wiped process.env, removed fetch/WebSocket, locked Module._load.
 * - Executes script inside null-prototype vm context with codeGeneration disabled
 *   and dynamic import blocked.
 */
const SANDBOX_WORKER_SOURCE = `
"use strict";
const vm = require("node:vm");
const Module = require("node:module");

for (const k of Object.keys(process.env)) {
  try { delete process.env[k]; } catch {}
}
for (const g of ["fetch", "WebSocket", "XMLHttpRequest", "EventSource", "BroadcastChannel"]) {
  try { delete globalThis[g]; } catch {}
}
if ("getBuiltinModule" in process) {
  try {
    Object.defineProperty(process, "getBuiltinModule", {
      value: function blockedGetBuiltinModule() {
        throw new Error("getBuiltinModule is disabled in crystal sandbox");
      },
      writable: false,
      configurable: false
    });
  } catch {
    try { delete process.getBuiltinModule; } catch {}
  }
}
Module._load = function blockedLoad(req) {
  throw new Error("Module loading is disabled in crystal sandbox: " + req);
};

function safeStr(v, fallback) {
  try {
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
    if (v === null || v === undefined) return fallback;
    const s = String(v);
    return typeof s === "string" ? s : fallback;
  } catch {
    try {
      return Object.prototype.toString.call(v);
    } catch {
      return fallback;
    }
  }
}

let nextId = 1;
const pending = new Map();

function rpc(kind, payload) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, kind });
    process.send({ type: "rpc", id, kind, ...payload });
  });
}

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "rpc_result") {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.value);
    else entry.reject(new Error(msg.error || "Tool error"));
    return;
  }
  if (msg.type !== "run") return;

  try {
    const ctx = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false }
    });

    // Build inputs, data, tools, secret, log inside the VM realm so no host objects or errors escape.
    const bootstrapScript = new vm.Script(\`
      (function makeSandboxBindings(inputsJson, dataJson, bridge) {
        function deepFreeze(v) {
          if (v && typeof v === "object") {
            Object.freeze(v);
            for (const k of Object.keys(v)) deepFreeze(v[k]);
          }
          return v;
        }
        const inputs = deepFreeze(JSON.parse(inputsJson));
        const data = deepFreeze(JSON.parse(dataJson));
        const call = async (kind, payload) => {
          const envelope = JSON.parse(await bridge(kind, JSON.stringify(payload)));
          if (!envelope.ok) throw new Error(envelope.error || "Tool error");
          return envelope.value;
        };
        const tools = Object.freeze({
          readFile: (arg) => call("tool", { tool: "readFile", arg }),
          listFiles: (arg) => call("tool", { tool: "listFiles", arg }),
          writeFile: (arg) => call("tool", { tool: "writeFile", arg }),
          exec: (arg) => call("tool", { tool: "exec", arg }),
          git: (arg) => call("tool", { tool: "git", arg })
        });
        const secret = (name) => call("secret", { name });
        const log = (message) => {
          let text;
          try { text = typeof message === "string" ? message : String(message); }
          catch { text = "[unstringifiable]"; }
          return call("log", { message: text });
        };
        return Object.freeze({ inputs, data, tools, secret, log });
      })
    \`, { filename: "crystal-bootstrap.js" });

    const makeBindings = bootstrapScript.runInContext(ctx, { timeout: 1000 });
    const bridge = async (kind, payloadJson) => {
      try {
        const payload = JSON.parse(payloadJson);
        const res = await rpc(kind, payload);
        return JSON.stringify({ ok: true, value: res });
      } catch (err) {
        const msgText = err && typeof err === "object" && err.message !== undefined
          ? safeStr(err.message, "Tool error")
          : safeStr(err, "Tool error");
        return JSON.stringify({ ok: false, error: msgText });
      }
    };
    const bindings = makeBindings(
      JSON.stringify(msg.inputs ?? {}),
      JSON.stringify(msg.data ?? {}),
      bridge
    );

    const userSource = '"use strict";\\n(async ({ inputs, data, tools, secret, log }) => {\\n' + msg.script + '\\n})';
    const scriptObj = new vm.Script(userSource, {
      filename: "crystal-script.mjs",
      importModuleDynamically() {
        throw new Error("Dynamic import is disabled in crystal sandbox");
      }
    });
    const fn = scriptObj.runInContext(ctx, { timeout: msg.timeoutMs });
    if (typeof fn !== "function") {
      throw new Error("Crystal script did not evaluate to a function");
    }
    const output = await fn(bindings);
    let pendingTools = 0;
    for (const entry of pending.values()) {
      if (entry.kind === "tool") pendingTools++;
    }
    const outputJson = JSON.stringify(output === undefined ? null : output);
    if (typeof outputJson === "string" && outputJson.length > 524288) {
      throw new Error("Crystal script output exceeded maximum allowed size (512KB)");
    }
    process.send({
      type: "done",
      ok: true,
      output: outputJson === undefined ? null : JSON.parse(outputJson),
      unawaitedRpcs: pendingTools
    }, () => process.exit(0));
  } catch (err) {
    let errMsg = "Unknown error";
    let errName = "Error";
    try {
      if (err && typeof err === "object") {
        errMsg = err.message !== undefined ? safeStr(err.message, "Unknown error") : safeStr(err, "Unknown error");
        if (typeof err.name === "string" && err.name.length > 0) errName = err.name;
      } else {
        errMsg = safeStr(err, "Unknown error");
      }
    } catch {
      errMsg = "Non-stringifiable error";
    }
    process.send({
      type: "done",
      ok: false,
      error: errMsg,
      errorName: errName
    }, () => process.exit(0));
  }
});
`;

async function runSandboxedScript({ script, inputs, data, tools, secrets, usedSecrets, logs, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--permission", "--no-addons", "--disallow-code-generation-from-strings", "-e", SANDBOX_WORKER_SOURCE],
      {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {},
        windowsHide: true
      }
    );

    let settled = false;
    let timedOut = false;
    let doneReceived = false;
    let rpcCount = 0;
    let totalLogBytes = 0;
    let stderrBuf = "";
    const inFlightRpcs = new Set();

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (!child.killed && child.exitCode === null) child.kill("SIGKILL");
      } catch { /* ignore */ }
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish({ ok: false, timedOut: true, error: `Script timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk.toString("utf8");
    });

    child.on("message", async (msg) => {
      if (settled || !msg || typeof msg !== "object") return;
      if (msg.type === "done") {
        doneReceived = true;
        const hadUnawaited = inFlightRpcs.size > 0 || (typeof msg.unawaitedRpcs === "number" && msg.unawaitedRpcs > 0);
        if (inFlightRpcs.size > 0) {
          await Promise.allSettled([...inFlightRpcs]);
        }
        if (settled) return;
        if (hadUnawaited) {
          finish({
            ok: false,
            error: "Crystal script exited with unawaited in-flight tool call(s)"
          });
        } else if (msg.ok) {
          finish({ ok: true, output: msg.output });
        } else {
          finish({ ok: false, error: msg.error, errorName: msg.errorName });
        }
        return;
      }
      if (msg.type === "rpc") {
        rpcCount++;
        if (rpcCount > MAX_RPC_CALLS) {
          if (child.connected) {
            child.send({ type: "rpc_result", id: msg.id, ok: false, error: "Exceeded max tool call limit" });
          }
          return;
        }
        const rpcPromise = (async () => {
          try {
            let value;
            if (msg.kind === "tool") {
              const fn = tools[msg.tool];
              if (typeof fn !== "function") throw new Error(`Unknown tool: ${msg.tool}`);
              value = await fn(msg.arg);
            } else if (msg.kind === "secret") {
              if (typeof msg.name !== "string" || msg.name.length === 0) {
                throw new Error("secret(name) requires a non-empty string name");
              }
              const val = secrets && Object.prototype.hasOwnProperty.call(secrets, msg.name)
                ? secrets[msg.name]
                : undefined;
              if (typeof val === "string" && val.length > 0) {
                usedSecrets.push(val);
              }
              value = val;
            } else if (msg.kind === "log") {
              if (totalLogBytes < MAX_TOTAL_LOG_BYTES) {
                const rawMsg = typeof msg.message === "string" ? msg.message.slice(0, MAX_LOG_ENTRY_BYTES * 2) : "";
                let entry = scrubSecrets(rawMsg, usedSecrets);
                if (Buffer.byteLength(entry, "utf8") > MAX_LOG_ENTRY_BYTES) {
                  entry = Buffer.from(entry, "utf8").subarray(0, MAX_LOG_ENTRY_BYTES).toString("utf8");
                }
                const entryBytes = Buffer.byteLength(entry, "utf8");
                if (totalLogBytes + entryBytes <= MAX_TOTAL_LOG_BYTES) {
                  logs.push(entry);
                  totalLogBytes += entryBytes;
                }
              }
              value = true;
            } else {
              throw new Error(`Unknown RPC kind: ${msg.kind}`);
            }
            if (!settled && child.connected) {
              child.send({ type: "rpc_result", id: msg.id, ok: true, value });
            }
          } catch (err) {
            if (err && err.code === "CRYSTAL_TIMEOUT") {
              timedOut = true;
              finish({ ok: false, timedOut: true, error: err.message });
              return;
            }
            if (!settled && child.connected) {
              child.send({
                type: "rpc_result",
                id: msg.id,
                ok: false,
                error: scrubSecrets(err?.message ?? String(err), usedSecrets)
              });
            }
          }
        })();
        inFlightRpcs.add(rpcPromise);
        rpcPromise.finally(() => { inFlightRpcs.delete(rpcPromise); });
      }
    });

    child.on("error", (err) => {
      finish({ ok: false, error: err.message });
    });

    child.on("close", async (code, signal) => {
      if (settled || doneReceived) return;
      if (inFlightRpcs.size > 0) {
        await Promise.allSettled([...inFlightRpcs]);
      }
      if (!settled) {
        finish({
          ok: false,
          timedOut,
          error: timedOut
            ? `Script timed out after ${timeoutMs}ms`
            : `Sandbox exited unexpectedly (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`
        });
      }
    });

    child.send({ type: "run", script, inputs, data, timeoutMs });
  });
}

function checkExpectation(expect, stepResult) {
  if (!expect) return null;
  if (expect.exitCode !== undefined) {
    if (typeof stepResult?.exitCode !== "number" || stepResult.exitCode !== expect.exitCode) {
      return `expected exitCode ${expect.exitCode}, got ${stepResult?.exitCode}`;
    }
  }
  const searchable = typeof stepResult === "string"
    ? stepResult
    : [stepResult?.stdout, stepResult?.stderr, stepResult?.content, JSON.stringify(stepResult)]
      .filter((s) => typeof s === "string")
      .join("\n");
  if (expect.contains !== undefined && !searchable.includes(expect.contains)) {
    return `expected output to contain "${expect.contains}"`;
  }
  if (expect.notContains !== undefined && searchable.includes(expect.notContains)) {
    return `expected output not to contain "${expect.notContains}"`;
  }
  return null;
}

const DEFAULT_CLOCK_TOLERANCE_MS = 500;

/**
 * Verify that a Crystal's linked `.md` source file still exists, matches its recorded SHA-256,
 * and has not been modified after the Crystal's recorded `lastWriteUtc` (or `compiledUtc`).
 * When neither timestamp is present (legacy/manual `source: { file, sha256 }`), compares `sha256` only.
 */
export function checkSourceFreshness(crystal, workspaceRoot, { clockToleranceMs = DEFAULT_CLOCK_TOLERANCE_MS } = {}) {
  if (!crystal?.source?.file) {
    return {
      fresh: true,
      status: "none",
      sourceFile: null,
      isOlderThanSource: false
    };
  }
  const expectedSha256 = typeof crystal.source.sha256 === "string" ? crystal.source.sha256 : null;
  let sourceAbs;
  try {
    sourceAbs = resolveConfinedPath(workspaceRoot, crystal.source.file, { forWrite: false }).absPath;
  } catch (err) {
    return {
      fresh: false,
      status: "stale_source",
      sourceFile: crystal.source.file,
      expectedSha256,
      actualSha256: null,
      isOlderThanSource: false,
      reason: err.message
    };
  }
  if (!fs.existsSync(sourceAbs)) {
    return {
      fresh: false,
      status: "stale_source",
      sourceFile: crystal.source.file,
      expectedSha256,
      actualSha256: null,
      isOlderThanSource: false,
      reason: `Source file missing: ${crystal.source.file}`
    };
  }

  const stat = fs.statSync(sourceAbs);
  const sourceLastWriteUtc = stat.mtime.toISOString();
  const actualSha256 = crypto.createHash("sha256").update(fs.readFileSync(sourceAbs)).digest("hex");
  const hashMatches = typeof expectedSha256 === "string" && actualSha256 === expectedSha256.toLowerCase();

  const recordedLastWriteUtc = typeof crystal.source.lastWriteUtc === "string" ? crystal.source.lastWriteUtc : null;
  const recordedCompiledUtc = typeof crystal.source.compiledUtc === "string" ? crystal.source.compiledUtc : null;
  const baselineUtc = recordedLastWriteUtc ?? recordedCompiledUtc;

  let isOlderThanSource = false;
  if (baselineUtc !== null) {
    const baselineMs = Date.parse(baselineUtc);
    const tol = typeof clockToleranceMs === "number" && Number.isFinite(clockToleranceMs) && clockToleranceMs >= 0
      ? clockToleranceMs
      : DEFAULT_CLOCK_TOLERANCE_MS;
    if (Number.isFinite(baselineMs) && stat.mtimeMs > baselineMs + tol) {
      isOlderThanSource = true;
    }
  }

  if (!hashMatches || isOlderThanSource) {
    let reason;
    if (!hashMatches && isOlderThanSource) {
      reason = `Source file changed on disk and is newer than compiled Crystal (recompile required): ${crystal.source.file}`;
    } else if (!hashMatches) {
      reason = `Source file changed on disk (recompile required): ${crystal.source.file}`;
    } else {
      reason = `Source file modified (${sourceLastWriteUtc}) after Crystal baseline (${baselineUtc}); recompile required: ${crystal.source.file}`;
    }
    return {
      fresh: false,
      status: "stale_source",
      sourceFile: crystal.source.file,
      expectedSha256,
      actualSha256,
      isOlderThanSource,
      sourceLastWriteUtc,
      recordedLastWriteUtc,
      recordedCompiledUtc,
      reason
    };
  }

  return {
    fresh: true,
    status: "fresh",
    sourceFile: crystal.source.file,
    expectedSha256,
    actualSha256,
    isOlderThanSource: false,
    sourceLastWriteUtc,
    recordedLastWriteUtc,
    recordedCompiledUtc
  };
}

/** Clear an existing write-ahead lockfile after human/operator reconciliation. */
export function clearWriteLock(stateDir, name) {
  const store = new WriteLockStore(stateDir);
  return store.release(name);
}

/**
 * Execute a Crystal v0.2 document through all safety gates.
 */
export async function runCrystal(crystal, options = {}) {
  const {
    workspaceRoot,
    stateDir = workspaceRoot ? path.join(workspaceRoot, ".crystals", "state") : undefined,
    inputs: rawInputs = {},
    confirmed = false,
    approve = false,
    allowExec = false,
    secrets = {},
    timeoutMs: rawTimeoutMs = DEFAULT_TIMEOUT_MS
  } = options;
  const timeoutMs =
    typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? Math.min(Math.floor(rawTimeoutMs), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;

  // Step 1 — Validate Crystal & Zero-Secret scan + validate inputs.
  const crystalCheck = validateCrystal(crystal);
  if (!crystalCheck.ok) {
    return { ok: false, status: "invalid", errors: crystalCheck.errors, toolsRun: 0, llmTokens: 0 };
  }
  let wsStat = null;
  try {
    if (typeof workspaceRoot === "string" && workspaceRoot.length > 0) {
      wsStat = fs.statSync(workspaceRoot);
    }
  } catch {
    wsStat = null;
  }
  if (!wsStat || !wsStat.isDirectory()) {
    return { ok: false, status: "invalid", errors: ["workspaceRoot must be an existing directory"], toolsRun: 0, llmTokens: 0 };
  }
  const inputCheck = validateInputs(crystal, rawInputs);
  if (!inputCheck.ok) {
    return { ok: false, status: "invalid", errors: inputCheck.errors, toolsRun: 0, llmTokens: 0 };
  }
  const validatedInputs = inputCheck.values;
  const hash = crystalHash(crystal);
  const envChecked = (crystal.checks ?? []).filter((c) => c.envSet).map((c) => c.envSet);

  // Step 2 — Approval Gate (pinned by exact SHA-256).
  const approvals = new ApprovalStore(stateDir);
  if (!approvals.isApproved(crystal.name, hash)) {
    if (approve === true) {
      approvals.approve(crystal);
    } else {
      return {
        ok: false,
        status: "needs_approval",
        name: crystal.name,
        hash,
        writes: Boolean(crystal.writes),
        confirm: Boolean(crystal.confirm),
        envChecked,
        toolsRun: 0,
        llmTokens: 0
      };
    }
  }

  // Step 3 — .md Source Freshness Check (SHA-256 + mtime vs recorded lastWriteUtc/compiledUtc).
  if (crystal.source?.file) {
    const freshness = checkSourceFreshness(crystal, workspaceRoot);
    if (!freshness.fresh) {
      return {
        ok: false,
        status: "stale_source",
        sourceFile: freshness.sourceFile,
        expectedSha256: freshness.expectedSha256,
        actualSha256: freshness.actualSha256,
        isOlderThanSource: freshness.isOlderThanSource,
        ...(freshness.sourceLastWriteUtc ? { sourceLastWriteUtc: freshness.sourceLastWriteUtc } : {}),
        ...(freshness.recordedLastWriteUtc ? { recordedLastWriteUtc: freshness.recordedLastWriteUtc } : {}),
        ...(freshness.recordedCompiledUtc ? { recordedCompiledUtc: freshness.recordedCompiledUtc } : {}),
        reason: freshness.reason,
        toolsRun: 0,
        llmTokens: 0
      };
    }
  }

  // Step 4 — Pre-Checks (fileExists, dirExists, envSet — never reads env values).
  for (const chk of crystal.checks ?? []) {
    if (chk.fileExists) {
      let ok = false;
      try {
        const { absPath } = resolveConfinedPath(workspaceRoot, chk.fileExists, { forWrite: false });
        ok = fs.existsSync(absPath) && fs.statSync(absPath).isFile();
      } catch {
        ok = false;
      }
      if (!ok) {
        return {
          ok: false,
          status: "drift",
          reason: `Required file missing: ${chk.fileExists}`,
          failedCheck: chk,
          sourceFile: crystal.source?.file ?? null,
          repairHint: `Restore "${chk.fileExists}" or recompile the Crystal for the updated workspace.`,
          toolsRun: 0,
          llmTokens: 0
        };
      }
    } else if (chk.dirExists) {
      let ok = false;
      try {
        const { absPath } = resolveConfinedPath(workspaceRoot, chk.dirExists, { forWrite: false });
        ok = fs.existsSync(absPath) && fs.statSync(absPath).isDirectory();
      } catch {
        ok = false;
      }
      if (!ok) {
        return {
          ok: false,
          status: "drift",
          reason: `Required directory missing: ${chk.dirExists}`,
          failedCheck: chk,
          sourceFile: crystal.source?.file ?? null,
          repairHint: `Create directory "${chk.dirExists}" or recompile the Crystal.`,
          toolsRun: 0,
          llmTokens: 0
        };
      }
    } else if (chk.envSet) {
      const isSet = typeof process.env[chk.envSet] === "string" && process.env[chk.envSet].length > 0;
      if (!isSet) {
        return {
          ok: false,
          status: "drift",
          reason: `Required environment variable is not set: ${chk.envSet}`,
          failedCheck: chk,
          sourceFile: crystal.source?.file ?? null,
          repairHint: `Set environment variable ${chk.envSet} before re-running.`,
          toolsRun: 0,
          llmTokens: 0
        };
      }
    }
  }

  // Step 5 — Confirmation Gate.
  if (crystal.confirm === true && confirmed !== true) {
    return {
      ok: false,
      status: "needs_confirmation",
      name: crystal.name,
      hash,
      writes: Boolean(crystal.writes),
      summary: crystal.description,
      scrubbedInputs: scrubValue(validatedInputs),
      toolsRun: 0,
      llmTokens: 0
    };
  }

  // Step 6 — Unconditional existing write-lock check + Write-Ahead Lock for writes: true.
  const lockStore = new WriteLockStore(stateDir);
  let acquiredLock = null;
  if (crystal.writes === true) {
    const attempt = lockStore.acquire(crystal.name, {
      hash,
      inputs: scrubValue(validatedInputs)
    });
    if (!attempt.acquired) {
      return {
        ok: false,
        status: "uncertain_write",
        name: crystal.name,
        hash,
        lockInfo: attempt.existing,
        reason: `Write lock already exists for "${crystal.name}". Reconcile state and call clearWriteLock before retrying.`,
        toolsRun: 0,
        llmTokens: 0
      };
    }
    acquiredLock = attempt.lock;
  } else {
    const existingLock = lockStore.get(crystal.name);
    if (existingLock) {
      return {
        ok: false,
        status: "uncertain_write",
        name: crystal.name,
        hash,
        lockInfo: existingLock,
        reason: `Write lock already exists for "${crystal.name}". Reconcile state and call clearWriteLock before retrying.`,
        toolsRun: 0,
        llmTokens: 0
      };
    }
  }

  // Step 7 — Execute code.steps OR sandboxed code.script.
  let toolsRun = 0;
  const logs = [];
  const usedSecrets = [];
  const deadline = Date.now() + timeoutMs;

  const tools = createWorkspaceTools({
    workspaceRoot,
    writes: Boolean(crystal.writes),
    allowExec,
    timeoutMs,
    deadline,
    usedSecrets,
    onToolRun: () => { toolsRun++; }
  });

  if (crystal.code.steps) {
    const stepOutputs = {};
    let lastResult = null;
    try {
      for (let i = 0; i < crystal.code.steps.length; i++) {
        const step = crystal.code.steps[i];
        const scope = { inputs: validatedInputs, data: crystal.data ?? {}, steps: stepOutputs, ...stepOutputs };
        let resolvedArgs;
        if (step.tool === "exec" && step.args && typeof step.args.command === "string") {
          if (step.args.cmd !== undefined || step.args.args !== undefined) {
            throw new Error("exec cannot specify both command string and cmd/args");
          }
          // Tokenize command template FIRST, then interpolate each individual argv token.
          const parsed = tokenizeExecCommandString(step.args.command);
          const toArgStr = (v) => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? ""));
          const cmd = toArgStr(interpolateValue(parsed.cmd, scope));
          const args = parsed.args.map((tok) => toArgStr(interpolateValue(tok, scope)));
          resolvedArgs = {};
          for (const [k, v] of Object.entries(step.args)) {
            if (k === "command" || k === "cmd" || k === "args" || k === "__proto__") continue;
            Object.defineProperty(resolvedArgs, k, {
              value: interpolateValue(v, scope),
              enumerable: true,
              writable: true,
              configurable: true
            });
          }
          resolvedArgs.cmd = cmd;
          resolvedArgs.args = args;
        } else {
          resolvedArgs = interpolateValue(step.args ?? {}, scope);
        }
        const fn = tools[step.tool];
        const stepResult = await fn(resolvedArgs);
        lastResult = stepResult;
        const outputKey = step.saveAs ?? step.id;
        if (
          typeof outputKey === "string" &&
          outputKey.length > 0 &&
          outputKey !== "__proto__" &&
          outputKey !== "constructor" &&
          outputKey !== "prototype"
        ) {
          Object.defineProperty(stepOutputs, outputKey, {
            value: stepResult,
            enumerable: true,
            writable: true,
            configurable: true
          });
        }

        const expectErr = checkExpectation(step.expect, stepResult);
        if (expectErr) {
          const failurePayload = {
            ok: false,
            status: acquiredLock ? "uncertain_write" : "failed",
            hash,
            error: scrubSecrets(`Step ${i} (${step.tool}) failed expectation: ${expectErr}`, usedSecrets),
            result: scrubValue(stepOutputs, usedSecrets),
            logs: scrubValue(logs, usedSecrets),
            toolsRun,
            llmTokens: 0
          };
          if (acquiredLock) failurePayload.lockInfo = acquiredLock;
          return failurePayload;
        }
      }
      if (acquiredLock) lockStore.release(crystal.name);
      return {
        ok: true,
        status: "ok",
        hash,
        summary: scrubSecrets(crystal.description, usedSecrets),
        result: scrubValue(Object.keys(stepOutputs).length > 0 ? stepOutputs : lastResult, usedSecrets),
        logs: scrubValue(logs, usedSecrets),
        toolsRun,
        llmTokens: 0
      };
    } catch (err) {
      const isTimeout = err?.code === "CRYSTAL_TIMEOUT" || /timed out/i.test(err?.message ?? "");
      const payload = {
        ok: false,
        status: acquiredLock ? "uncertain_write" : (isTimeout ? "timeout" : "failed"),
        hash,
        error: scrubSecrets(err?.message ?? String(err), usedSecrets),
        logs: scrubValue(logs, usedSecrets),
        toolsRun,
        llmTokens: 0
      };
      if (acquiredLock) payload.lockInfo = acquiredLock;
      return payload;
    }
  }

  // Sandboxed code.script path.
  const execResult = await runSandboxedScript({
    script: crystal.code.script,
    inputs: validatedInputs,
    data: crystal.data ?? {},
    tools,
    secrets,
    usedSecrets,
    logs,
    timeoutMs
  });

  if (!execResult.ok) {
    const payload = {
      ok: false,
      status: acquiredLock ? "uncertain_write" : (execResult.timedOut ? "timeout" : "failed"),
      hash,
      error: scrubSecrets(execResult.error ?? "Script failed", usedSecrets),
      errorName: typeof execResult.errorName === "string" ? scrubSecrets(execResult.errorName, usedSecrets) : undefined,
      logs: scrubValue(logs, usedSecrets),
      toolsRun,
      llmTokens: 0
    };
    if (acquiredLock) payload.lockInfo = acquiredLock;
    return payload;
  }

  const out = execResult.output;
  const scriptOk = out && typeof out === "object" && typeof out.ok === "boolean" ? out.ok : true;
  const rawSummary = out && typeof out === "object" && typeof out.summary === "string"
    ? out.summary
    : crystal.description;
  if (!scriptOk) {
    const payload = {
      ok: false,
      status: acquiredLock ? "uncertain_write" : "failed",
      hash,
      summary: scrubSecrets(rawSummary, usedSecrets),
      result: scrubValue(out?.result ?? out, usedSecrets),
      logs: scrubValue(logs, usedSecrets),
      toolsRun,
      llmTokens: 0
    };
    if (acquiredLock) payload.lockInfo = acquiredLock;
    return payload;
  }

  if (acquiredLock) lockStore.release(crystal.name);
  return {
    ok: true,
    status: "ok",
    hash,
    summary: scrubSecrets(rawSummary, usedSecrets),
    result: scrubValue(out && typeof out === "object" && "result" in out ? out.result : out, usedSecrets),
    logs: scrubValue(logs, usedSecrets),
    toolsRun,
    llmTokens: 0
  };
}
