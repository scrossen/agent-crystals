import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  containsSecret as crystalContainsSecret,
  isSafeRegexPattern,
  scanValueForSecrets as crystalScanValueForSecrets,
  scrubSecrets as crystalScrubSecrets,
  scrubValue as crystalScrubValue,
} from './crystal.mjs';

export const REDACTED_SECRET = '[REDACTED_SECRET]';
export const REDACTED_SENSITIVE_PATH = '[REDACTED_SENSITIVE_PATH]';

// ---------------------------------------------------------------------------
// Security: Zero-Secret & Sensitive-Path Detection / Scrubbing
// ---------------------------------------------------------------------------

const CRYSTAL_REDACTED_MARKER_RE = /\[REDACTED(?::[A-Za-z0-9_.-]+)?\]/;

const EXTRA_SECRET_PATTERNS = [
  // Stripe-style sk_/pk_/rk_ tokens (supplementing crystal.mjs)
  {
    regex: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
    replace: REDACTED_SECRET,
  },
  // Shorter GitHub/OpenAI/Slack tokens & HTTP Basic headers (supplementing crystal.mjs)
  {
    regex: /\b(Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: `$1 ${REDACTED_SECRET}`,
  },
  // Single-dash CLI flag secrets & colon key: value assignments
  {
    regex: /(?:^|[\s;|&])(-(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|client[_-]?secret|token))(?:=|[ \t]+)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s'"`;&|]{4,})/gi,
    replace: (matched) => {
      const lead = /^[\s;|&]+/.exec(matched)?.[0] ?? '';
      return `${lead}${REDACTED_SECRET}`;
    },
  },
  {
    regex: /\b(password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?key|auth[_-]?token|client[_-]?secret|private[_-]?key|token)[ \t]*:[ \t]*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s'"`,;{}]{4,})/gi,
    replace: `$1: ${REDACTED_SECRET}`,
  },
];

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.htpasswd',
  'htpasswd',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'service-account.json',
  'appsettings.development.json',
  'dev.json',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
]);

const SENSITIVE_PATH_TOKEN_REGEX =
  /(^|[\s"'`(=,;:])((?:[A-Za-z]:)?(?:[\\/A-Za-z0-9._~-]*[\\/])?(?:\.env(?:\.[A-Za-z0-9_-]+)?|\.git(?:[\\/][^\s"'`;&|]+)?|\.crystals(?:[\\/][^\s"'`;&|]+)?|\.ssh[\\/][^\s"'`;&|]+|\.gnupg[\\/][^\s"'`;&|]+|\.aws[\\/]credentials|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)|(?:credentials|secrets)\.json|[^\s"'`;&|/\\]+\.(?:pem|key|p12|pfx)))(?=$|[\s"'`),;:!?])/gi;

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Returns true if a file path targets a known sensitive/secret file or protected metadata dir.
 */
export function isSensitivePath(filePath) {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (trimmed.includes(REDACTED_SENSITIVE_PATH)) {
    return true;
  }

  const normalized = trimmed.replace(/\\/g, '/').toLowerCase();
  const segments = normalized
    .split('/')
    .filter(Boolean)
    .map((seg) => seg.replace(/[. ]+$/, ''));
  if (segments.length === 0) return false;

  // Block ALL .git and .crystals paths (as well as .ssh and .gnupg directories)
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '.git' || seg === '.crystals' || seg === '.ssh' || seg === '.gnupg') {
      return true;
    }
    if (seg === '.aws' && segments[i + 1] === 'credentials') {
      return true;
    }
  }

  const base = segments[segments.length - 1];
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) {
    return true;
  }
  if (SENSITIVE_BASENAMES.has(base)) {
    return true;
  }

  const ext = path.posix.extname(base);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}

function stringHasRawSecret(text) {
  if (typeof text !== 'string' || !text) return false;
  if (crystalContainsSecret(text)) return true;
  for (const { regex } of EXTRA_SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(text)) return true;
  }
  return false;
}

function stringHasSensitivePathToken(text) {
  if (typeof text !== 'string' || !text) return false;
  if (isSensitivePath(text)) return true;
  SENSITIVE_PATH_TOKEN_REGEX.lastIndex = 0;
  return SENSITIVE_PATH_TOKEN_REGEX.test(text);
}

/**
 * Recursively checks whether a string, array, or object contains a raw secret,
 * suspicious secret property (via crystal.mjs), or a redaction sentinel.
 */
export function containsSecret(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    if (
      value.includes(REDACTED_SECRET) ||
      value.includes(REDACTED_SENSITIVE_PATH) ||
      CRYSTAL_REDACTED_MARKER_RE.test(value)
    ) {
      return true;
    }
    return stringHasRawSecret(value);
  }
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (crystalScanValueForSecrets(value).length > 0) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.some((item) => containsSecret(item, seen));
  }
  for (const [k, v] of Object.entries(value)) {
    if (containsSecret(k, seen) || containsSecret(v, seen)) return true;
  }
  return false;
}

function containsSensitiveReference(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return containsSecret(value) || stringHasSensitivePathToken(value);
  }
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (crystalScanValueForSecrets(value).length > 0) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.some((item) => containsSensitiveReference(item, seen));
  }
  for (const [k, v] of Object.entries(value)) {
    if (containsSensitiveReference(k, seen) || containsSensitiveReference(v, seen)) {
      return true;
    }
  }
  return false;
}

function scrubString(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = crystalScrubSecrets(text);
  for (const { regex, replace } of EXTRA_SECRET_PATTERNS) {
    regex.lastIndex = 0;
    out = out.replace(regex, replace);
  }
  if (isSensitivePath(out)) {
    return REDACTED_SENSITIVE_PATH;
  }
  SENSITIVE_PATH_TOKEN_REGEX.lastIndex = 0;
  out = out.replace(SENSITIVE_PATH_TOKEN_REGEX, `$1${REDACTED_SENSITIVE_PATH}`);
  return out;
}

/**
 * Deeply clones and scrubs secrets (including keys and SUSPICIOUS_KEY_RE via crystal.mjs)
 * & sensitive paths from any JSON-compatible value while safely skipping prototype keys.
 */
export function scrubSecrets(value, seen = new WeakMap()) {
  if (typeof value === 'string') {
    return scrubString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (Array.isArray(value)) {
    const arr = [];
    seen.set(value, arr);
    for (const item of value) {
      arr.push(scrubSecrets(item, seen));
    }
    return arr;
  }
  const obj = {};
  seen.set(value, obj);
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    const cleanKey = scrubString(k);
    if (FORBIDDEN_OBJECT_KEYS.has(cleanKey)) continue;

    let cleanVal;
    if (typeof v === 'string' && v.trim().length > 0) {
      // Delegate suspicious-key redaction (SUSPICIOUS_KEY_RE) to crystal.mjs scrubValue
      const single = {};
      Object.defineProperty(single, k, { value: v, enumerable: true });
      const scrubbedSingle = crystalScrubValue(single);
      const probedVal = Object.values(scrubbedSingle)[0];
      cleanVal =
        probedVal === '[REDACTED:secret_property_literal]'
          ? probedVal
          : scrubString(v);
    } else {
      cleanVal = scrubSecrets(v, seen);
    }

    Object.defineProperty(obj, cleanKey, {
      value: cleanVal,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return obj;
}

// ---------------------------------------------------------------------------
// 1. TraceStore: Bounded Append-Only JSONL with Zero-Secret Scrubbing
// ---------------------------------------------------------------------------

export class TraceStore {
  /**
   * @param {string | { path?: string, rootDir?: string, maxEntries?: number }} [pathOrOptions]
   */
  constructor(pathOrOptions = {}) {
    if (typeof pathOrOptions === 'string') {
      this.filePath = pathOrOptions;
      this.maxEntries = 500;
    } else {
      const rootDir = pathOrOptions.rootDir ?? process.cwd();
      this.filePath =
        pathOrOptions.path ?? path.join(rootDir, '.crystals', 'state', 'traces.jsonl');
      this.maxEntries =
        Number.isInteger(pathOrOptions.maxEntries) && pathOrOptions.maxEntries > 0
          ? pathOrOptions.maxEntries
          : 500;
    }
  }

  /**
   * Scrubs and appends a trace turn to the bounded JSONL store.
   */
  record(turn) {
    if (!turn || typeof turn !== 'object') {
      throw new TypeError('Trace turn must be an object');
    }

    const hadSensitiveContent = containsSensitiveReference(turn);
    const scrubbedTurnId =
      typeof turn.turnId === 'string' && turn.turnId.trim()
        ? scrubString(turn.turnId.trim())
        : `t-${crypto.randomBytes(6).toString('hex')}`;
    const rawTs =
      typeof turn.timestamp === 'string' && turn.timestamp.trim()
        ? scrubString(turn.timestamp.trim())
        : '';
    const safeTimestamp =
      rawTs && !containsSensitiveReference(rawTs) && !Number.isNaN(Date.parse(rawTs))
        ? rawTs
        : new Date().toISOString();

    const normalized = {
      turnId: scrubbedTurnId,
      timestamp: safeTimestamp,
      prompt: typeof turn.prompt === 'string' ? scrubString(turn.prompt) : '',
      calls: Array.isArray(turn.calls)
        ? turn.calls.map((call) => this.#scrubCall(call))
        : [],
      succeeded: Boolean(turn.succeeded),
    };
    if (hadSensitiveContent) {
      normalized.redacted = true;
    }

    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });

    const serialized = JSON.stringify(normalized);
    const existingLines = this.#readRawLines();

    if (existingLines.length + 1 <= this.maxEntries) {
      fs.appendFileSync(this.filePath, `${serialized}\n`, { encoding: 'utf8', mode: 0o600 });
    } else {
      const keepCount = this.maxEntries - 1;
      const kept = keepCount > 0 ? existingLines.slice(-keepCount) : [];
      kept.push(serialized);
      this.#atomicWrite(`${kept.join('\n')}\n`);
    }

    return normalized;
  }

  append(turn) {
    return this.record(turn);
  }

  /**
   * Reads all valid trace entries from the JSONL file.
   */
  readAll() {
    const lines = this.#readRawLines();
    const entries = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') {
          entries.push(parsed);
        }
      } catch {
        // Skip corrupt lines gracefully
      }
    }
    return entries;
  }

  load() {
    return this.readAll();
  }

  /**
   * Removes the trace file if it exists.
   */
  clear() {
    if (fs.existsSync(this.filePath)) {
      fs.unlinkSync(this.filePath);
    }
  }

  #scrubCall(call) {
    if (!call || typeof call !== 'object') {
      return { tool: 'unknown', args: {}, ok: false };
    }
    const callTouchedSensitive = containsSensitiveReference(call);
    const scrubbed = scrubSecrets(call);
    if (callTouchedSensitive) {
      if ('output' in scrubbed) scrubbed.output = REDACTED_SECRET;
      if ('stdout' in scrubbed) scrubbed.stdout = REDACTED_SECRET;
      if ('stderr' in scrubbed) scrubbed.stderr = REDACTED_SECRET;
      if ('content' in scrubbed) scrubbed.content = REDACTED_SECRET;
      scrubbed.redacted = true;
    }
    return scrubbed;
  }

  #readRawLines() {
    if (!fs.existsSync(this.filePath)) return [];
    const content = fs.readFileSync(this.filePath, 'utf8');
    if (!content) return [];
    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  #atomicWrite(content) {
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.renameSync(tmpPath, this.filePath);
      } catch {
        fs.writeFileSync(this.filePath, content, { encoding: 'utf8', mode: 0o600 });
      }
    } finally {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Shell & Tool Call Normalization
// ---------------------------------------------------------------------------

const EXPLORATORY_TOOLS = new Set([
  'readfile',
  'read_file',
  'listfiles',
  'list_files',
  'listdir',
  'list_dir',
  'grep',
  'grep_search',
  'glob',
  'find',
  'find_by_name',
  'search',
  'stat',
  'cat',
]);

const EXPLORATORY_BINARIES = new Set([
  'ls',
  'dir',
  'find',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'cat',
  'head',
  'tail',
  'tree',
  'pwd',
  'which',
  'where',
]);

const KNOWN_HYPHEN_SUBCOMMANDS = new Set([
  'rev-parse',
  'ls-files',
  'ls-tree',
  'cat-file',
  'diff-tree',
  'diff-index',
  'show-ref',
  'for-each-ref',
  'cherry-pick',
  'dry-run',
]);

const VALUE_TAKING_SHORT_FLAGS = new Set([
  '-n',
  '-m',
  '-f',
  '-o',
  '-c',
  '-p',
  '-k',
  '-t',
  '-d',
  '-C',
  '-I',
  '-L',
  '-e',
  '-w',
]);

const MUTATING_TOOLS = new Set([
  'writefile',
  'write_file',
  'editfile',
  'edit_file',
  'deletefile',
  'delete_file',
  'removefile',
  'remove_file',
  'applypatch',
  'apply_patch',
  'mkdir',
  'movefile',
  'move_file',
]);

const MUTATING_GIT_SUBCOMMANDS = new Set([
  'add',
  'commit',
  'push',
  'reset',
  'clean',
  'checkout',
  'switch',
  'merge',
  'rebase',
  'revert',
  'cherry-pick',
  'tag',
  'rm',
  'mv',
  'stash',
  'apply',
  'am',
]);

const MUTATING_EXEC_BINARIES = new Set([
  'rm',
  'rmdir',
  'del',
  'erase',
  'mv',
  'move',
  'cp',
  'copy',
  'mkdir',
  'touch',
  'chmod',
  'chown',
  'deploy',
]);

const SHELL_OPERATORS = new Set(['&&', '||', '|', ';', '>', '>>', '<', '2>&1']);

const TOOL_NAME_ALIASES = new Map([
  ['readfile', 'readFile'],
  ['read_file', 'readFile'],
  ['listfiles', 'listFiles'],
  ['list_files', 'listFiles'],
  ['listdir', 'listFiles'],
  ['list_dir', 'listFiles'],
  ['writefile', 'writeFile'],
  ['write_file', 'writeFile'],
  ['exec', 'exec'],
  ['shell', 'exec'],
  ['shell.exec', 'exec'],
  ['run_command', 'exec'],
  ['bash', 'exec'],
  ['git', 'git'],
]);

const GIT_VALUE_GLOBAL_FLAGS = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
]);

function canonicalizeToolName(rawTool) {
  const lower = String(rawTool ?? '').trim().toLowerCase();
  return TOOL_NAME_ALIASES.get(lower) ?? null;
}

function normalizeBinaryName(rawBin) {
  const str = String(rawBin ?? '').trim();
  if (!str) return '';
  const base = str.split(/[\\/]/).pop() ?? str;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, '');
}

function extractGitSubcommand(tokens) {
  if (!Array.isArray(tokens)) return '';
  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i] ?? '');
    if (!tok) continue;
    if (tok === '--') return '';
    if (tok.startsWith('-')) {
      if (tok.includes('=')) continue;
      if (GIT_VALUE_GLOBAL_FLAGS.has(tok)) {
        i++; // skip the value argument of this global git flag
      }
      continue;
    }
    return tok.toLowerCase();
  }
  return '';
}

function isSafeRelativeFilePath(p) {
  if (typeof p !== 'string' || p.trim().length === 0 || p.includes('\0')) return false;
  if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.includes(':') || p.startsWith('\\') || p.startsWith('/')) {
    return false;
  }
  const parts = p.split(/[\\/]+/);
  return !parts.some((seg) => seg === '..');
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Tokenizes a shell command string while preserving Windows path backslashes.
 */
function tokenizeCommand(command) {
  if (typeof command !== 'string') return [];
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  const flush = () => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      flush();
      continue;
    }

    // Two-char shell operators
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '>>') {
      flush();
      tokens.push(two);
      i++;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '>' || ch === '<') {
      flush();
      tokens.push(ch);
      continue;
    }

    current += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}

function formatCommandTokens(tokens) {
  return tokens
    .map((tok) => {
      if (!tok) return '""';
      if (/[\s"'`]/.test(tok) && !tok.startsWith('{{')) {
        return `"${tok.replace(/"/g, '\\"')}"`;
      }
      return tok;
    })
    .join(' ');
}

function looksLikePathValue(val) {
  if (typeof val !== 'string' || !val) return false;
  if (/^https?:\/\//i.test(val)) return false;
  if (val.includes('/') || val.includes('\\')) return true;
  // Filename with a common extension like foo.py, Cargo.toml, README.md
  if (/^[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,5}$/.test(val) && !val.startsWith('.')) {
    return true;
  }
  return false;
}

function looksLikeSubcommand(token) {
  if (typeof token !== 'string' || !token) return false;
  if (KNOWN_HYPHEN_SUBCOMMANDS.has(token)) return true;
  return /^[a-z][a-z0-9_]*$/.test(token);
}

function looksLikePythonModule(token) {
  if (typeof token !== 'string' || !token) return false;
  if (token.includes('/') || token.includes('\\')) return false;
  if (/\.(?:py|js|ts|mjs|cjs|json|toml|md|txt|yaml|yml|sh)$/i.test(token)) return false;
  return /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/.test(token);
}

/**
 * Classifies command tokens into structural literals vs variable argument slots.
 */
function parseCommandShape(tokens, { isGit = false } = {}) {
  const parts = []; // { kind: 'lit', text } | { kind: 'slot', slotIndex, keyHint, value }
  const slots = []; // { keyHint, value }
  const binary = isGit ? 'git' : normalizeBinaryName(tokens[0] ?? '');
  const isPython = binary === 'python' || binary === 'python3' || binary === 'py';
  let subcommandSeen = false;
  let prevToken = '';
  let seenRunSubcommand = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    if (SHELL_OPERATORS.has(tok)) {
      parts.push({ kind: 'lit', text: tok });
      prevToken = tok;
      continue;
    }

    if (!isGit && i === 0) {
      parts.push({ kind: 'lit', text: tok });
      prevToken = tok;
      continue;
    }

    // --flag=value
    const eqMatch = /^(--[A-Za-z0-9][A-Za-z0-9_-]*=)(.+)$/.exec(tok);
    if (eqMatch) {
      const [, prefix, val] = eqMatch;
      const slotIndex = slots.length;
      slots.push({ keyHint: prefix.replace(/^--/, '').replace(/=$/, ''), value: val });
      parts.push({ kind: 'prefixedSlot', prefix, slotIndex });
      prevToken = tok;
      continue;
    }

    // Flag token (-x, --foo)
    if (/^-{1,2}[A-Za-z][A-Za-z0-9_-]*$/.test(tok)) {
      parts.push({ kind: 'lit', text: tok });
      prevToken = tok;
      continue;
    }

    // Value immediately after python -m (module name is structural, e.g., py_compile, pytest)
    if (isPython && prevToken === '-m' && looksLikePythonModule(tok)) {
      parts.push({ kind: 'lit', text: tok });
      subcommandSeen = true;
      prevToken = tok;
      continue;
    }

    // Value immediately following a value-taking flag (e.g., -n 1, or git global value flags)
    if (
      VALUE_TAKING_SHORT_FLAGS.has(prevToken) ||
      (isGit && !subcommandSeen && GIT_VALUE_GLOBAL_FLAGS.has(prevToken))
    ) {
      const slotIndex = slots.length;
      slots.push({ keyHint: prevToken.replace(/^-+/, ''), value: tok });
      parts.push({ kind: 'slot', slotIndex });
      prevToken = tok;
      continue;
    }

    // First subcommand token (e.g., git log, git --no-pager commit, npm test, npm run, cargo build)
    const isSubcmdPos = isGit ? !subcommandSeen : !subcommandSeen && i === 1;
    if (isSubcmdPos && looksLikeSubcommand(tok)) {
      parts.push({ kind: 'lit', text: tok });
      subcommandSeen = true;
      if (tok === 'run') seenRunSubcommand = true;
      prevToken = tok;
      continue;
    }

    // Script name right after `npm/yarn/pnpm/cargo run <script>`
    if (
      !isGit &&
      seenRunSubcommand &&
      prevToken === 'run' &&
      /^[a-z][a-z0-9:_-]*$/.test(tok) &&
      !looksLikePathValue(tok)
    ) {
      parts.push({ kind: 'lit', text: tok });
      prevToken = tok;
      continue;
    }

    // Otherwise: positional argument slot
    const slotIndex = slots.length;
    slots.push({ keyHint: looksLikePathValue(tok) ? 'path' : 'arg', value: tok });
    parts.push({ kind: 'slot', slotIndex });
    prevToken = tok;
  }

  const sigParts = parts.map((p) => {
    if (p.kind === 'lit') return p.text;
    if (p.kind === 'prefixedSlot') return `${p.prefix}<ARG>`;
    return '<ARG>';
  });

  return {
    parts,
    slots,
    shapeSig: sigParts.join('\u001f'),
    binary,
    exploratoryExec: !isGit && EXPLORATORY_BINARIES.has(binary),
  };
}

/**
 * Normalizes any raw tool call into a structural representation for subsequence mining.
 */
function normalizeCall(call) {
  const rawTool = String(call.tool ?? '').trim();
  const tool = canonicalizeToolName(rawTool) ?? rawTool;
  const toolLower = tool.toLowerCase();
  const args = call.args && typeof call.args === 'object' ? call.args : {};

  // 1. Shell / exec tool (normalized to canonical "exec" with "command" arg)
  if (tool === 'exec') {
    const sourceKey =
      typeof args.command === 'string'
        ? 'command'
        : typeof args.cmd === 'string'
          ? 'cmd'
          : 'command';
    const commandStr = typeof args[sourceKey] === 'string' ? args[sourceKey] : '';
    const tokens = tokenizeCommand(commandStr);
    const parsed = parseCommandShape(tokens, { isGit: false });

    const extraKeys = Object.keys(args)
      .filter((k) => k !== sourceKey)
      .sort();
    const extraSlots = [];
    for (const k of extraKeys) {
      const v = args[k];
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        extraSlots.push({ keyHint: k, value: String(v), origType: typeof v });
      }
    }

    const allSlots = [
      ...parsed.slots.map((s) => ({ ...s, source: 'command' })),
      ...extraSlots.map((s) => ({ ...s, source: 'extra' })),
    ];

    const extraSig = extraKeys.length > 0 ? `|extra:${extraKeys.join(',')}` : '';
    return {
      raw: call,
      tool: 'exec',
      toolLower: 'exec',
      kind: 'exec',
      commandKey: 'command',
      parsed,
      extraKeys,
      slots: allSlots,
      baseSignature: `exec|${parsed.shapeSig}${extraSig}`,
      isExploratory: parsed.exploratoryExec,
    };
  }

  // 2. Git tool
  if (tool === 'git' && Array.isArray(args.args)) {
    const tokens = args.args.map((t) => String(t));
    const parsed = parseCommandShape(tokens, { isGit: true });

    const extraKeys = Object.keys(args)
      .filter((k) => k !== 'args')
      .sort();
    const extraSlots = [];
    for (const k of extraKeys) {
      const v = args[k];
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        extraSlots.push({ keyHint: k, value: String(v), origType: typeof v });
      }
    }

    const allSlots = [
      ...parsed.slots.map((s) => ({ ...s, source: 'gitArgs' })),
      ...extraSlots.map((s) => ({ ...s, source: 'extra' })),
    ];
    const extraSig = extraKeys.length > 0 ? `|extra:${extraKeys.join(',')}` : '';

    return {
      raw: call,
      tool,
      toolLower,
      kind: 'git',
      parsed,
      extraKeys,
      slots: allSlots,
      baseSignature: `git|${parsed.shapeSig}${extraSig}`,
      isExploratory: false,
    };
  }

  // 3. Key-value tools (readFile, writeFile, listFiles, grep, custom tools)
  const keys = Object.keys(args).sort();
  const slots = keys.map((k) => {
    const v = args[k];
    const serialized =
      typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
        ? String(v)
        : JSON.stringify(v);
    return {
      keyHint: k,
      value: serialized,
      rawValue: v,
      origType: typeof v,
      source: 'arg',
    };
  });

  return {
    raw: call,
    tool,
    toolLower,
    kind: 'kv',
    keys,
    slots,
    baseSignature: `${toolLower}|keys:${keys.join(',')}`,
    isExploratory: EXPLORATORY_TOOLS.has(toolLower),
  };
}

/**
 * Checks whether a value appears as a standalone bounded token in a prompt string.
 */
function isValueInPrompt(prompt, value) {
  if (typeof prompt !== 'string' || !prompt) return false;
  if (typeof value !== 'string' || value.length < 2) return false;
  const escaped = escapeRegExp(value);
  // Bounded on left by start or separator, on right by end, separator, or sentence-ending dot
  const re = new RegExp(
    `(?:^|[\\s"'(\\[{,;:])` + escaped + `(?=$|[\\s"')\\]},;:!?]|\\.(?:$|[\\s"')\\]},;:!?]))`,
    'i'
  );
  return re.test(prompt);
}

/**
 * Computes per-turn grounding sets: which slot values appear in the prompt
 * or repeat across multiple steps within the same turn.
 */
function buildTurnContext(turn, normalizedCalls) {
  const prompt = typeof turn.prompt === 'string' ? turn.prompt : '';
  const valueStepCounts = new Map();

  for (let idx = 0; idx < normalizedCalls.length; idx++) {
    const seenInStep = new Set();
    for (const slot of normalizedCalls[idx].slots) {
      if (slot.value && !seenInStep.has(slot.value)) {
        seenInStep.add(slot.value);
        valueStepCounts.set(slot.value, (valueStepCounts.get(slot.value) ?? 0) + 1);
      }
    }
  }

  const groundedValues = new Set();
  for (const [val, count] of valueStepCounts.entries()) {
    if (count >= 2 || isValueInPrompt(prompt, val)) {
      groundedValues.add(val);
    }
  }

  return {
    turnId: turn.turnId,
    prompt,
    calls: normalizedCalls,
    groundedValues,
    sigCounts: countByBaseSig(normalizedCalls),
  };
}

function countByBaseSig(calls) {
  const counts = new Map();
  for (const c of calls) {
    counts.set(c.baseSignature, (counts.get(c.baseSignature) ?? 0) + 1);
  }
  return counts;
}

/**
 * Determines whether two normalized calls from different turns can align in a subsequence.
 * Returns { compatible: boolean, score: number, exact: boolean }.
 */
function compareCalls(callA, callB, ctxA, ctxB) {
  if (callA.baseSignature !== callB.baseSignature) {
    return { compatible: false, score: 0, exact: false };
  }
  if (callA.slots.length !== callB.slots.length) {
    return { compatible: false, score: 0, exact: false };
  }

  let allEqual = true;
  let allDiffGrounded = true;

  for (let i = 0; i < callA.slots.length; i++) {
    const valA = callA.slots[i].value;
    const valB = callB.slots[i].value;
    if (valA !== valB) {
      allEqual = false;
      const aGrounded = ctxA.groundedValues.has(valA);
      const bGrounded = ctxB.groundedValues.has(valB);
      if (!aGrounded || !bGrounded) {
        allDiffGrounded = false;
      }
    }
  }

  if (allEqual) {
    return { compatible: true, score: 1.15, exact: true };
  }

  // Exploratory calls (readFile, listFiles, grep, ls, etc.) with varying arguments
  // are ONLY compatible if the varying argument is grounded in the prompt or cross-step linked!
  if (callA.isExploratory && !allDiffGrounded) {
    return { compatible: false, score: 0, exact: false };
  }

  // Non-exploratory calls with grounded varying args get full score; ungrounded varying args
  // are still allowed only if all differing args aren't purely exploratory noise, at lower score.
  if (!allDiffGrounded) {
    return { compatible: false, score: 0, exact: false };
  }

  return { compatible: true, score: 1.0, exact: false };
}

/**
 * Fast multiset intersection upper bound before running DP LCS.
 */
function baseSigIntersectionSize(countsA, countsB) {
  let total = 0;
  for (const [sig, countA] of countsA.entries()) {
    const countB = countsB.get(sig);
    if (countB) total += Math.min(countA, countB);
  }
  return total;
}

/**
 * Weighted Longest Common Ordered Subsequence between two turn contexts.
 */
function weightedLcs(ctxA, ctxB) {
  const a = ctxA.calls;
  const b = ctxB.calls;
  const m = a.length;
  const n = b.length;

  // dpLen[i][j] and dpScore[i][j] for suffix A[i..], B[j..]
  const dpLen = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  const dpScore = Array.from({ length: m + 1 }, () => new Float64Array(n + 1));
  const compatCache = Array.from({ length: m }, () => new Array(n));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      const cmp = compareCalls(a[i], b[j], ctxA, ctxB);
      compatCache[i][j] = cmp;

      let bestLen = dpLen[i + 1][j];
      let bestScore = dpScore[i + 1][j];

      if (
        dpLen[i][j + 1] > bestLen ||
        (dpLen[i][j + 1] === bestLen && dpScore[i][j + 1] > bestScore)
      ) {
        bestLen = dpLen[i][j + 1];
        bestScore = dpScore[i][j + 1];
      }

      if (cmp.compatible) {
        const takeLen = 1 + dpLen[i + 1][j + 1];
        const takeScore = cmp.score + dpScore[i + 1][j + 1];
        if (takeLen > bestLen || (takeLen === bestLen && takeScore > bestScore)) {
          bestLen = takeLen;
          bestScore = takeScore;
        }
      }

      dpLen[i][j] = bestLen;
      dpScore[i][j] = bestScore;
    }
  }

  // Reconstruct matched index pairs
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const cmp = compatCache[i][j];
    if (
      cmp.compatible &&
      dpLen[i][j] === 1 + dpLen[i + 1][j + 1] &&
      Math.abs(dpScore[i][j] - (cmp.score + dpScore[i + 1][j + 1])) < 1e-9
    ) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (
      dpLen[i + 1][j] > dpLen[i][j + 1] ||
      (dpLen[i + 1][j] === dpLen[i][j + 1] && dpScore[i + 1][j] >= dpScore[i][j + 1])
    ) {
      i++;
    } else {
      j++;
    }
  }

  return pairs;
}

/**
 * Builds a canonical pattern descriptor from a matched pair's LCS so we can
 * align additional turns against it cleanly.
 */
function buildPatternFromPair(ctxA, ctxB, pairs) {
  const steps = pairs.map(([idxA, idxB]) => {
    const callA = ctxA.calls[idxA];
    const callB = ctxB.calls[idxB];
    const slotModes = callA.slots.map((slotA, sIdx) => {
      const slotB = callB.slots[sIdx];
      if (slotA.value === slotB.value) {
        return { mode: 'const', value: slotA.value };
      }
      return { mode: 'var' };
    });
    return {
      baseSignature: callA.baseSignature,
      isExploratory: callA.isExploratory,
      slotModes,
    };
  });

  const key = steps
    .map((s) => {
      const slotKey = s.slotModes
        .map((m) => (m.mode === 'const' ? `C:${m.value}` : 'V'))
        .join(',');
      return `${s.baseSignature}[${slotKey}]`;
    })
    .join(' => ');

  return { key, steps };
}

/**
 * Matches a candidate pattern as an ordered gapped subsequence inside a turn.
 * Returns array of matched call indices or null if the turn does not match.
 */
function matchPatternInTurn(pattern, ctx) {
  const steps = pattern.steps;
  const calls = ctx.calls;
  const k = steps.length;
  const n = calls.length;
  if (n < k) return null;

  // DP to find best matching subsequence (preferring exact matches)
  const NEG = -1e9;
  const dp = Array.from({ length: k + 1 }, () => new Float64Array(n + 1).fill(NEG));
  for (let j = 0; j <= n; j++) dp[k][j] = 0;

  const stepMatchesCall = (step, call) => {
    if (call.baseSignature !== step.baseSignature) return -1;
    if (call.slots.length !== step.slotModes.length) return -1;
    let score = 1.0;
    for (let s = 0; s < step.slotModes.length; s++) {
      const mode = step.slotModes[s];
      const val = call.slots[s].value;
      if (mode.mode === 'const') {
        if (val !== mode.value) return -1;
        score += 0.15;
      } else {
        if (step.isExploratory && !ctx.groundedValues.has(val)) return -1;
        if (!ctx.groundedValues.has(val)) return -1;
      }
    }
    return score;
  };

  for (let i = k - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      let best = dp[i][j + 1];
      const mScore = stepMatchesCall(steps[i], calls[j]);
      if (mScore > 0 && dp[i + 1][j + 1] > NEG / 2) {
        const take = mScore + dp[i + 1][j + 1];
        if (take > best) best = take;
      }
      dp[i][j] = best;
    }
  }

  if (dp[0][0] <= NEG / 2) return null;

  const indices = [];
  let i = 0;
  let j = 0;
  while (i < k && j < n) {
    const mScore = stepMatchesCall(steps[i], calls[j]);
    if (
      mScore > 0 &&
      dp[i + 1][j + 1] > NEG / 2 &&
      Math.abs(dp[i][j] - (mScore + dp[i + 1][j + 1])) < 1e-9
    ) {
      indices.push(j);
      i++;
      j++;
    } else {
      j++;
    }
  }
  return indices.length === k ? indices : null;
}

// ---------------------------------------------------------------------------
// 3. Prompt-Fragment Extraction
// ---------------------------------------------------------------------------

const LEADING_FILLER_REGEXES = [
  /^(?:hey|hi|hello|yo|ok|okay|alright|so|well|now|also|um|uh|thanks|thank you)\b[\s,:-]*/i,
  /^(?:please|pls|plz|kindly)\b[\s,:-]*/i,
  /^(?:can you|could you|would you|will you|can we|could we|let's|lets|i want you to|i need you to|i'd like you to|i would like you to|help me|go ahead and)\b[\s,:-]*/i,
  /^(?:quickly|just|briefly|now)\b[\s,:-]*/i,
];

const TRAILING_FILLER_REGEXES = [
  /[\s,:-]*(?:please|pls|plz|thanks|thank you|for me|right now|now)[.?!]*$/i,
];

const DANGLING_EDGE_WORDS = new Set([
  'and',
  'or',
  'then',
  'but',
  'so',
  'also',
  'plus',
  'for',
  'to',
  'of',
  'with',
  'the',
  'a',
  'an',
  'me',
  'my',
  'please',
  'pls',
]);

function stripPromptFiller(text) {
  let out = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();

  let changed = true;
  while (changed) {
    changed = false;
    for (const rx of LEADING_FILLER_REGEXES) {
      const next = out.replace(rx, '').trim();
      if (next !== out) {
        out = next;
        changed = true;
      }
    }
    for (const rx of TRAILING_FILLER_REGEXES) {
      const next = out.replace(rx, '').trim();
      if (next !== out) {
        out = next;
        changed = true;
      }
    }
  }

  // Strip trailing sentence punctuation
  out = out.replace(/[.?!;:,]+$/g, '').trim();
  return out;
}

/**
 * Single-pass, non-overlapping substitution of bound parameter values with `{{param}}`.
 */
function substituteBindingsInPrompt(prompt, bindings) {
  if (typeof prompt !== 'string' || !prompt) return '';
  const entries = Object.entries(bindings ?? {})
    .filter(([, val]) => typeof val === 'string' && val.length > 0)
    .sort((a, b) => b[1].length - a[1].length);

  if (entries.length === 0) return prompt;

  // Collect all non-overlapping replacement spans
  const spans = [];
  const overlapsExisting = (start, end) =>
    spans.some((s) => start < s.end && end > s.start);

  for (const [paramName, paramValue] of entries) {
    const escaped = escapeRegExp(paramValue);
    const re = new RegExp(
      `(^|[\\s"'(\\[{,;:])(` +
        escaped +
        `)(?=$|[\\s"')\\]},;:!?]|\\.(?:$|[\\s"')\\]},;:!?]))`,
      'gi'
    );
    let m;
    while ((m = re.exec(prompt)) !== null) {
      const matchStart = m.index + m[1].length;
      const matchEnd = matchStart + m[2].length;
      if (!overlapsExisting(matchStart, matchEnd)) {
        spans.push({
          start: matchStart,
          end: matchEnd,
          replacement: `{{${paramName}}}`,
        });
      }
    }
  }

  if (spans.length === 0) return prompt;
  spans.sort((a, b) => a.start - b.start);

  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += prompt.slice(cursor, span.start) + span.replacement;
    cursor = span.end;
  }
  out += prompt.slice(cursor);
  return out;
}

function splitPromptClauses(text) {
  if (!text) return [];
  const major = text
    .split(/(?:\r?\n|[;?!]+|\.(?=\s|$)|,\s*then\b)/i)
    .map((c) => stripPromptFiller(c))
    .filter(Boolean);

  const sub = [];
  for (const clause of major) {
    sub.push(clause);
    if (/\s+and\s+/i.test(clause)) {
      const parts = clause
        .split(/\s+and\s+/i)
        .map((p) => stripPromptFiller(p))
        .filter(Boolean);
      for (const p of parts) {
        if (p !== clause) sub.push(p);
      }
    }
  }
  return sub;
}

function tokenizeTriggerWords(str) {
  return str
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function trimDanglingTokens(tokens) {
  let start = 0;
  let end = tokens.length;
  while (start < end && DANGLING_EDGE_WORDS.has(tokens[start])) start++;
  while (end > start && DANGLING_EDGE_WORDS.has(tokens[end - 1])) end--;
  return tokens.slice(start, end);
}

function isContiguousSubspanOf(candidateStr, existingStr) {
  const candTokens = tokenizeTriggerWords(candidateStr);
  const existTokens = tokenizeTriggerWords(existingStr);
  if (candTokens.length === 0 || candTokens.length >= existTokens.length) return false;
  for (let i = 0; i <= existTokens.length - candTokens.length; i++) {
    let allMatch = true;
    for (let j = 0; j < candTokens.length; j++) {
      if (existTokens[i + j] !== candTokens[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

/**
 * Finds the longest common contiguous token sequences across an array of token arrays.
 */
function findCommonContiguousSpans(tokenArrays) {
  if (tokenArrays.length === 0) return [];
  if (tokenArrays.length === 1) return [tokenArrays[0]];

  const base = tokenArrays[0];
  const results = [];

  for (let len = base.length; len >= 1; len--) {
    for (let start = 0; start <= base.length - len; start++) {
      const slice = base.slice(start, start + len);
      const presentInAll = tokenArrays.slice(1).every((arr) => {
        for (let i = 0; i <= arr.length - len; i++) {
          let ok = true;
          for (let j = 0; j < len; j++) {
            if (arr[i + j] !== slice[j]) {
              ok = false;
              break;
            }
          }
          if (ok) return true;
        }
        return false;
      });
      if (presentInAll) {
        const trimmed = trimDanglingTokens(slice);
        if (trimmed.length > 0) {
          results.push(trimmed);
        }
      }
    }
    if (results.length > 0) {
      // Collect longest spans plus keep scanning only if none have all placeholders yet
      if (results.length >= 12) break;
    }
  }

  return results;
}

function isValidTriggerFragment(fragment, requiredParams) {
  if (typeof fragment !== 'string') return false;
  const cleaned = fragment.trim();
  if (cleaned.length < 3) return false;
  if (containsSensitiveReference(cleaned)) return false;
  if (hasNegativeIntent(cleaned)) return false;
  if (/\}\}\{\{/.test(cleaned)) return false;

  // Must contain at least one literal word outside `{{...}}` placeholders
  const literalText = cleaned.replace(/\{\{[^}]+\}\}/g, '').replace(/[^A-Za-z0-9]+/g, ' ').trim();
  if (literalText.length < 2) return false;

  // Must include every required parameter placeholder
  for (const param of requiredParams) {
    if (!cleaned.includes(`{{${param}}}`)) return false;
  }

  return true;
}

/**
 * Extracts shared action trigger fragment(s) across matched prompts and their per-turn bindings.
 *
 * @param {string[]} matchedPrompts
 * @param {Array<Record<string, string>>} matchedBindings
 * @param {{ requiredParams?: string[] }} [options]
 * @returns {string[]}
 */
export function extractTriggerFragments(
  matchedPrompts,
  matchedBindings = [],
  options = {}
) {
  if (!Array.isArray(matchedPrompts) || matchedPrompts.length === 0) {
    return [];
  }

  const requiredParams = Array.isArray(options.requiredParams)
    ? options.requiredParams
    : Object.keys(matchedBindings[0] ?? {});

  const templated = matchedPrompts.map((p, idx) =>
    substituteBindingsInPrompt(String(p ?? ''), matchedBindings[idx] ?? {})
  );

  // 1. Check clause-level exact intersection across all prompts
  const clauseSets = templated.map((t) => {
    const clauses = splitPromptClauses(t);
    const normalizedMap = new Map();
    for (const c of clauses) {
      const lower = c.toLowerCase();
      if (!normalizedMap.has(lower)) normalizedMap.set(lower, lower);
    }
    return normalizedMap;
  });

  const sharedClauses = [];
  if (clauseSets.length > 0) {
    for (const clause of clauseSets[0].keys()) {
      if (
        clauseSets.slice(1).every((set) => set.has(clause)) &&
        isValidTriggerFragment(clause, requiredParams)
      ) {
        sharedClauses.push(clause);
      }
    }
  }

  // Sort shared clauses longest first (most specific primary trigger first, then concise alias)
  sharedClauses.sort((a, b) => b.length - a.length);

  const triggers = [];
  const seen = new Set();
  const addTrigger = (frag) => {
    const norm = frag.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!seen.has(norm) && isValidTriggerFragment(norm, requiredParams)) {
      seen.add(norm);
      triggers.push(norm);
    }
  };

  for (const clause of sharedClauses) {
    addTrigger(clause);
  }

  // 2. If no exact shared clause covered all prompts, mine longest common contiguous token spans
  if (triggers.length === 0) {
    const tokenArrays = templated.map((t) =>
      tokenizeTriggerWords(stripPromptFiller(t))
    );
    const spans = findCommonContiguousSpans(tokenArrays);
    spans.sort((a, b) => b.length - a.length);
    for (const span of spans) {
      const candidate = span.join(' ');
      if (triggers.some((existing) => isContiguousSubspanOf(candidate, existing))) {
        continue;
      }
      addTrigger(candidate);
      if (triggers.length >= 2) break;
    }
  }

  // 3. Also synthesize a short leading action alias if the primary trigger is compound ("X and Y")
  //    and the leading clause alone contains all required params + an action verb.
  if (triggers.length === 1 && /\s+and\s+/i.test(triggers[0])) {
    const head = stripPromptFiller(triggers[0].split(/\s+and\s+/i)[0]);
    if (head && head !== triggers[0] && isValidTriggerFragment(head, requiredParams)) {
      addTrigger(head);
    }
  }

  return triggers.slice(0, 3);
}

// ---------------------------------------------------------------------------
// 4. Input Inference, Crystal Construction & Companion Markdown Generation
// ---------------------------------------------------------------------------

function inferParamTypeAndBaseName(values, keyHints) {
  const allPaths = values.every((v) => looksLikePathValue(v));
  const allNumbers = values.every((v) => /^-?\d+(?:\.\d+)?$/.test(v));
  const allUrls = values.every((v) => /^https?:\/\//i.test(v));

  const preferredHint = keyHints.find(
    (h) =>
      h &&
      h !== 'arg' &&
      h.length >= 2 &&
      /^[A-Za-z][A-Za-z0-9_-]*$/.test(h)
  );

  if (allPaths) {
    const baseName =
      preferredHint && preferredHint !== 'path' && preferredHint !== 'file'
        ? toCamelCase(preferredHint)
        : 'path';
    return {
      type: 'path',
      baseName,
      pattern: '^[^\\s"\'`;&|<>\\r\\n]+$',
    };
  }
  if (allNumbers) {
    return {
      type: 'number',
      baseName: preferredHint ? toCamelCase(preferredHint) : 'number',
      pattern: '^-?\\d+(?:\\.\\d+)?$',
    };
  }
  if (allUrls) {
    return {
      type: 'string',
      baseName: preferredHint ? toCamelCase(preferredHint) : 'url',
      pattern: '^https?://[^\\s"\'`;&|<>\\r\\n]+$',
    };
  }
  return {
    type: 'string',
    baseName: preferredHint ? toCamelCase(preferredHint) : 'target',
    pattern: '^[^"\'`;&|<>\\r\\n]+$',
  };
}

function toCamelCase(str) {
  return String(str)
    .replace(/[-_\s]+([A-Za-z0-9])/g, (_, ch) => ch.toUpperCase())
    .replace(/^[^A-Za-z]+/, '')
    .replace(/^[A-Z]/, (ch) => ch.toLowerCase()) || 'target';
}

function slugifyName(text, fallback = 'mined-crystal') {
  const cleaned = String(text ?? '')
    .replace(/\{\{[^}]+\}\}/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return /^[a-z0-9][a-z0-9-]{1,63}$/.test(cleaned) ? cleaned : fallback;
}

function isMutatingStep(step) {
  const toolLower = String(step.tool ?? '').toLowerCase();
  if (MUTATING_TOOLS.has(toolLower)) return true;

  if (toolLower === 'git') {
    const args = Array.isArray(step.args?.args) ? step.args.args : [];
    const sub = extractGitSubcommand(args);
    if (MUTATING_GIT_SUBCOMMANDS.has(sub)) return true;
  }

  if (
    toolLower === 'exec' ||
    toolLower === 'shell' ||
    toolLower === 'shell.exec' ||
    toolLower === 'run_command' ||
    toolLower === 'bash'
  ) {
    const cmd = String(step.args?.command ?? step.args?.cmd ?? '');
    const tokens = tokenizeCommand(cmd);
    const bin = normalizeBinaryName(tokens[0] ?? '');
    if (MUTATING_EXEC_BINARIES.has(bin)) return true;
    if (tokens.includes('>') || tokens.includes('>>')) return true;
    if (
      (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'pip' || bin === 'pip3') &&
      ['install', 'publish', 'uninstall', 'remove'].includes((tokens[1] ?? '').toLowerCase())
    ) {
      return true;
    }
    if (bin === 'git' && MUTATING_GIT_SUBCOMMANDS.has(extractGitSubcommand(tokens.slice(1)))) {
      return true;
    }
  }

  return false;
}

function materializeStep(normCall, slotBindings, stepIndex) {
  const id = `step-${stepIndex + 1}`;

  if (normCall.kind === 'exec') {
    const tokens = [];
    for (const p of normCall.parsed.parts) {
      if (p.kind === 'lit') {
        tokens.push(p.text);
      } else if (p.kind === 'prefixedSlot') {
        tokens.push(`${p.prefix}${slotBindings[p.slotIndex]}`);
      } else if (p.kind === 'slot') {
        tokens.push(slotBindings[p.slotIndex]);
      }
    }
    const args = { [normCall.commandKey]: formatCommandTokens(tokens) };
    const extraOffset = normCall.parsed.slots.length;
    for (let i = 0; i < normCall.extraKeys.length; i++) {
      args[normCall.extraKeys[i]] = slotBindings[extraOffset + i];
    }
    return { id, tool: normCall.tool, args };
  }

  if (normCall.kind === 'git') {
    const gitArgs = [];
    for (const p of normCall.parsed.parts) {
      if (p.kind === 'lit') {
        gitArgs.push(p.text);
      } else if (p.kind === 'prefixedSlot') {
        gitArgs.push(`${p.prefix}${slotBindings[p.slotIndex]}`);
      } else if (p.kind === 'slot') {
        gitArgs.push(slotBindings[p.slotIndex]);
      }
    }
    const args = { args: gitArgs };
    const extraOffset = normCall.parsed.slots.length;
    for (let i = 0; i < normCall.extraKeys.length; i++) {
      args[normCall.extraKeys[i]] = slotBindings[extraOffset + i];
    }
    return { id, tool: normCall.tool, args };
  }

  // kv tool
  const args = {};
  for (let i = 0; i < normCall.keys.length; i++) {
    const key = normCall.keys[i];
    const bound = slotBindings[i];
    const orig = normCall.slots[i];
    if (
      typeof bound === 'string' &&
      !bound.includes('{{') &&
      orig.origType !== 'string'
    ) {
      args[key] = orig.rawValue;
    } else {
      args[key] = bound;
    }
  }
  return { id, tool: normCall.tool, args };
}

/**
 * Mines repeated gapped tool-call subsequences across noisy agent traces and
 * emits v0.2 Crystal JSON candidates + companion Markdown.
 *
 * @param {Array<object>} traces
 * @param {{ minSupport?: number, minLength?: number, maxCandidates?: number }} [options]
 */
export function mineCrystalCandidates(traces, options = {}) {
  if (!Array.isArray(traces) || traces.length === 0) return [];

  const minSupport =
    Number.isInteger(options.minSupport) && options.minSupport >= 2
      ? options.minSupport
      : 2;
  const minLength =
    Number.isInteger(options.minLength) && options.minLength >= 1
      ? options.minLength
      : 2;
  const maxCandidates =
    Number.isInteger(options.maxCandidates) && options.maxCandidates > 0
      ? options.maxCandidates
      : 20;

  // 1. Filter to succeeded turns; sanitize/drop failed or sensitive calls
  const contexts = [];
  for (const turn of traces) {
    if (!turn || turn.succeeded !== true || !Array.isArray(turn.calls)) continue;
    // If the turn prompt itself has raw secrets or sensitive paths, reject the turn
    if (containsSensitiveReference(turn.prompt ?? '')) continue;

    const validCalls = [];
    for (const call of turn.calls) {
      if (!call || call.ok !== true) continue;
      if (call.exitCode !== undefined && call.exitCode !== 0) continue;
      if (call.redacted === true) continue;
      if (containsSensitiveReference(call)) continue;
      // Skip non-schema tools (e.g. grep) so emitted Crystals only use valid v0.2 tools
      if (!canonicalizeToolName(call.tool)) continue;
      validCalls.push(normalizeCall(call));
    }

    if (validCalls.length >= minLength) {
      contexts.push(buildTurnContext(turn, validCalls));
    }
  }

  if (contexts.length < minSupport) return [];

  // 2. Discover candidate gapped subsequences across turn pairs
  const patternMap = new Map();
  for (let i = 0; i < contexts.length; i++) {
    for (let j = i + 1; j < contexts.length; j++) {
      if (
        baseSigIntersectionSize(contexts[i].sigCounts, contexts[j].sigCounts) <
        minLength
      ) {
        continue;
      }
      const pairs = weightedLcs(contexts[i], contexts[j]);
      if (pairs.length < minLength) continue;

      const pattern = buildPatternFromPair(contexts[i], contexts[j], pairs);
      if (!patternMap.has(pattern.key)) {
        patternMap.set(pattern.key, pattern);
      }
    }
  }

  // 3. Match every candidate pattern across ALL valid turns to determine full support
  const rawCandidates = [];
  for (const pattern of patternMap.values()) {
    const matchedTurns = [];
    for (const ctx of contexts) {
      const indices = matchPatternInTurn(pattern, ctx);
      if (indices) {
        matchedTurns.push({ ctx, indices });
      }
    }
    if (matchedTurns.length < minSupport) continue;

    rawCandidates.push({
      pattern,
      matchedTurns,
      turnIdSet: new Set(matchedTurns.map((m) => m.ctx.turnId)),
    });
  }

  // 4. Prune subsumed candidates (if A is a shorter subsequence on a subset of B's turns)
  const isSubsequenceSteps = (shortSteps, longSteps) => {
    let si = 0;
    for (let li = 0; li < longSteps.length && si < shortSteps.length; li++) {
      if (shortSteps[si].baseSignature === longSteps[li].baseSignature) {
        si++;
      }
    }
    return si === shortSteps.length;
  };

  const isSubsetSet = (sub, sup) => {
    for (const item of sub) {
      if (!sup.has(item)) return false;
    }
    return true;
  };

  const keptRaw = rawCandidates.filter((cand, idx) => {
    for (let otherIdx = 0; otherIdx < rawCandidates.length; otherIdx++) {
      if (idx === otherIdx) continue;
      const other = rawCandidates[otherIdx];
      const sameTurns =
        cand.turnIdSet.size === other.turnIdSet.size &&
        isSubsetSet(cand.turnIdSet, other.turnIdSet);
      const strictlySubsumed =
        isSubsetSet(cand.turnIdSet, other.turnIdSet) &&
        isSubsequenceSteps(cand.pattern.steps, other.pattern.steps) &&
        (other.pattern.steps.length > cand.pattern.steps.length ||
          other.turnIdSet.size > cand.turnIdSet.size);

      if (strictlySubsumed) return false;
      if (
        sameTurns &&
        other.pattern.steps.length === cand.pattern.steps.length &&
        otherIdx < idx &&
        cand.pattern.key === other.pattern.key
      ) {
        return false;
      }
    }
    return true;
  });

  // 5. Build v0.2 Crystals with unified inputs, checks, data, triggers, and markdown
  const results = [];
  const emittedSignatures = new Set();

  for (const raw of keptRaw) {
    const built = buildCandidateCrystal(raw.matchedTurns, minLength);
    if (!built) continue;

    // Final Zero-Secret & Sensitive-Path gate
    if (containsSensitiveReference(built.crystal)) continue;

    const dedupKey = JSON.stringify({
      steps: built.crystal.code.steps,
      triggers: built.crystal.triggers,
    });
    if (emittedSignatures.has(dedupKey)) continue;
    emittedSignatures.add(dedupKey);

    results.push(built);
  }

  results.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (b.support !== a.support) return b.support - a.support;
    return b.crystal.code.steps.length - a.crystal.code.steps.length;
  });

  return results.slice(0, maxCandidates);
}

function buildCandidateCrystal(matchedTurns, minLength) {
  const numSteps = matchedTurns[0].indices.length;
  const numTurns = matchedTurns.length;
  if (numSteps < minLength) return null;

  // Analyze every (stepIdx, slotIdx) across all matched turns
  const vectorToParam = new Map(); // JSON(values) -> { name, values, keyHints }
  const usedParamNames = new Set();
  const perStepSlotBindings = [];
  const checks = [];
  const seenChecks = new Set();
  const constantFiles = [];
  const seenConstantFiles = new Set();
  const constantArgs = {};

  const allocateParamName = (baseName) => {
    if (!usedParamNames.has(baseName)) {
      usedParamNames.add(baseName);
      return baseName;
    }
    let idx = 2;
    while (usedParamNames.has(`${baseName}${idx}`)) idx++;
    const name = `${baseName}${idx}`;
    usedParamNames.add(name);
    return name;
  };

  for (let s = 0; s < numSteps; s++) {
    const templateCall = matchedTurns[0].ctx.calls[matchedTurns[0].indices[s]];
    const slotCount = templateCall.slots.length;
    const slotBindings = [];

    for (let slotIdx = 0; slotIdx < slotCount; slotIdx++) {
      const values = matchedTurns.map(
        ({ ctx, indices }) => ctx.calls[indices[s]].slots[slotIdx].value
      );
      const allIdentical = values.every((v) => v === values[0]);

      if (allIdentical) {
        const constantVal = values[0];
        slotBindings.push(constantVal);

        // Constant readFile path -> checks: [{ fileExists }] + data.files (only safe relative paths!)
        if (
          (templateCall.toolLower === 'readfile' ||
            templateCall.toolLower === 'read_file') &&
          templateCall.slots[slotIdx].keyHint === 'path'
        ) {
          if (isSafeRelativeFilePath(constantVal) && !isSensitivePath(constantVal)) {
            const checkKey = `fileExists:${constantVal}`;
            if (!seenChecks.has(checkKey)) {
              seenChecks.add(checkKey);
              checks.push({ fileExists: constantVal });
            }
            if (!seenConstantFiles.has(constantVal)) {
              seenConstantFiles.add(constantVal);
              constantFiles.push(constantVal);
            }
          }
        } else if (looksLikePathValue(constantVal) && isSafeRelativeFilePath(constantVal) && !isSensitivePath(constantVal)) {
          if (!seenConstantFiles.has(constantVal)) {
            seenConstantFiles.add(constantVal);
            constantFiles.push(constantVal);
          }
        }
      } else {
        // Varying slot -> unify identical per-turn vectors into ONE shared input!
        const vecKey = JSON.stringify(values);
        let paramInfo = vectorToParam.get(vecKey);
        if (!paramInfo) {
          const keyHints = [templateCall.slots[slotIdx].keyHint];
          const inferred = inferParamTypeAndBaseName(values, keyHints);
          const name = allocateParamName(inferred.baseName);
          paramInfo = {
            name,
            type: inferred.type,
            pattern: inferred.pattern,
            values,
            keyHints,
          };
          vectorToParam.set(vecKey, paramInfo);
        } else {
          paramInfo.keyHints.push(templateCall.slots[slotIdx].keyHint);
        }
        slotBindings.push(`{{${paramInfo.name}}}`);
      }
    }

    // Record constant git/exec flags into crystal.data
    if (templateCall.kind === 'git') {
      const constGitTokens = [];
      for (const p of templateCall.parsed.parts) {
        if (p.kind === 'lit') {
          constGitTokens.push(p.text);
        } else if (p.kind === 'slot' && !String(slotBindings[p.slotIndex]).startsWith('{{')) {
          constGitTokens.push(slotBindings[p.slotIndex]);
        }
      }
      if (constGitTokens.length > 0) {
        constantArgs[`step${s + 1}GitFlags`] = constGitTokens;
      }
    }

    perStepSlotBindings.push({ templateCall, slotBindings });
  }

  // Build inputs schema and per-turn bindings map
  const inputs = {};
  const perTurnBindings = Array.from({ length: numTurns }, () => ({}));

  for (const info of vectorToParam.values()) {
    inputs[info.name] = {
      type: info.type,
      required: true,
      pattern: info.pattern,
      examples: Array.from(new Set(info.values)),
    };
    for (let t = 0; t < numTurns; t++) {
      perTurnBindings[t][info.name] = info.values[t];
    }
  }

  // Materialize code.steps
  const steps = perStepSlotBindings.map(({ templateCall, slotBindings }, sIdx) =>
    materializeStep(templateCall, slotBindings, sIdx)
  );

  // Build data object
  const data = {};
  if (constantFiles.length > 0) {
    data.files = constantFiles;
  }
  if (Object.keys(constantArgs).length > 0) {
    data.constants = constantArgs;
  }

  // Extract prompt trigger fragments
  const matchedPrompts = matchedTurns.map(({ ctx }) => ctx.prompt);
  const requiredParams = Object.keys(inputs);
  const triggers = extractTriggerFragments(matchedPrompts, perTurnBindings, {
    requiredParams,
  });

  // Determine writes / confirm flags
  const writes = steps.some((step) => isMutatingStep(step));
  const confirm = writes;

  const fallbackName = steps.map((s) => s.tool).join('-');
  const name = slugifyName(triggers[0] ?? fallbackName, slugifyName(fallbackName));
  const description = triggers[0]
    ? `Auto-mined workflow (${steps.length} steps) for: ${triggers[0]}`
    : `Auto-mined workflow (${steps.length} steps: ${steps.map((s) => s.tool).join(' -> ')})`;

  const crystal = {
    crystal: '0.2',
    name,
    description,
    source: null,
    triggers,
    inputs,
    checks,
    data,
    code: { steps },
    writes,
    confirm,
  };

  // Compute confidence score (0..1)
  const supportFactor = Math.min(1, numTurns / 4);
  const lengthFactor = Math.min(1, steps.length / 3);
  const triggerFactor = triggers.length > 0 ? 1.0 : 0.4;
  const confidence = Number(
    (0.35 * supportFactor + 0.35 * lengthFactor + 0.3 * triggerFactor).toFixed(3)
  );

  return {
    crystal,
    markdown: generateCompanionMarkdown(crystal),
    support: numTurns,
    turnIds: matchedTurns.map(({ ctx }) => ctx.turnId),
    confidence,
    bindings: perTurnBindings,
  };
}

function yamlQuote(str) {
  return JSON.stringify(String(str ?? ''));
}

function safeFence(content) {
  let fence = '```';
  while (String(content).includes(fence)) {
    fence += '`';
  }
  return fence;
}

/**
 * Generates a clean, human-readable companion Markdown document for a v0.2 Crystal.
 */
export function generateCompanionMarkdown(crystal) {
  if (!crystal || typeof crystal !== 'object') {
    throw new TypeError('Crystal must be an object');
  }

  const lines = [];
  lines.push('---');
  lines.push(`crystal: ${yamlQuote(crystal.crystal ?? '0.2')}`);
  lines.push(`name: ${yamlQuote(crystal.name ?? 'unnamed-crystal')}`);
  lines.push(`description: ${yamlQuote(crystal.description ?? '')}`);
  lines.push(`writes: ${Boolean(crystal.writes)}`);
  lines.push(`confirm: ${Boolean(crystal.confirm)}`);

  const triggers = Array.isArray(crystal.triggers) ? crystal.triggers : [];
  if (triggers.length > 0) {
    lines.push('triggers:');
    for (const trig of triggers) {
      lines.push(`  - ${yamlQuote(trig)}`);
    }
  } else {
    lines.push('triggers: []');
  }
  lines.push('---');
  lines.push('');

  const inputEntries = Object.entries(crystal.inputs ?? {});

  lines.push(`# ${crystal.name ?? 'Crystal'}`);
  lines.push('');
  if (crystal.description) {
    lines.push(crystal.description);
    lines.push('');
  }

  if (triggers.length > 0) {
    lines.push('## Triggers');
    lines.push('');
    for (const trig of triggers) {
      lines.push(`- \`${trig.replace(/`/g, "'")}\``);
    }
    lines.push('');
  }

  if (inputEntries.length > 0) {
    lines.push('## Inputs');
    lines.push('');
    for (const [k, def] of inputEntries) {
      const req = def?.required !== false ? 'required' : 'optional';
      lines.push(`- \`${k}\` (${def?.type ?? 'string'}, ${req})`);
    }
    lines.push('');
  }

  const checks = Array.isArray(crystal.checks) ? crystal.checks : [];
  if (checks.length > 0) {
    lines.push('## Checks');
    lines.push('');
    for (const chk of checks) {
      if (chk && typeof chk === 'object' && typeof chk.fileExists === 'string') {
        lines.push(`- [ ] \`fileExists\`: \`${chk.fileExists}\``);
      } else {
        lines.push(`- [ ] \`${JSON.stringify(chk)}\``);
      }
    }
    lines.push('');
  }

  const data = crystal.data && typeof crystal.data === 'object' ? crystal.data : {};
  if (Object.keys(data).length > 0) {
    const jsonText = JSON.stringify(data, null, 2);
    const fence = safeFence(jsonText);
    lines.push('## Data');
    lines.push('');
    lines.push(`${fence}json`);
    lines.push(jsonText);
    lines.push(fence);
    lines.push('');
  }

  const steps = Array.isArray(crystal.code?.steps) ? crystal.code.steps : [];
  lines.push('## Steps');
  lines.push('');
  steps.forEach((step, idx) => {
    const tool = step.tool ?? 'step';
    lines.push(`### ${idx + 1}. \`${tool}\``);
    lines.push('');
    if (
      (tool.toLowerCase() === 'exec' ||
        tool.toLowerCase() === 'shell' ||
        tool.toLowerCase() === 'run_command' ||
        tool.toLowerCase() === 'bash') &&
      typeof (step.args?.command ?? step.args?.cmd) === 'string'
    ) {
      const cmd = step.args.command ?? step.args.cmd;
      const fence = safeFence(cmd);
      lines.push(`${fence}sh`);
      lines.push(cmd);
      lines.push(fence);
    } else if (tool.toLowerCase() === 'git' && Array.isArray(step.args?.args)) {
      const cmd = `git ${formatCommandTokens(step.args.args.map(String))}`;
      const fence = safeFence(cmd);
      lines.push(`${fence}sh`);
      lines.push(cmd);
      lines.push(fence);
    } else {
      const body = JSON.stringify(step.args ?? {}, null, 2);
      const fence = safeFence(body);
      lines.push(`${fence}json`);
      lines.push(body);
      lines.push(fence);
    }
    lines.push('');
  });

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 5. Runtime Prompt-Fragment Matcher with Negative-Intent Guard
// ---------------------------------------------------------------------------

const NEGATIVE_INTENT_REGEX =
  /\b(?:don['’]?t|do\s+not|doesn['’]?t|does\s+not|didn['’]?t|did\s+not|won['’]?t|will\s+not|wouldn['’]?t|would\s+not|can['’]?t|cannot|shouldn['’]?t|should\s+not|never(?:\s*mind)?|skip|skipping|avoid|avoiding|without|exclude|excluding|omit|omitting|ignore|ignoring|cancel|canceling|cancelling|abort|aborting|stop|stopping|nope|nah|wait|refrain\s+from|hold\s+off(?:\s+on)?|no\s+need\s+to|not\s+to|no)\b/i;

const LEADING_NEGATION_REGEX = /^\s*(?:no\b[\s,:-]*|not\b\s+)/i;

const GLOBAL_CANCELLATION_REGEX =
  /\b(?:never\s*mind|scratch\s+that|forget\s+it|cancel\s+that|no,?\s*don['’]?t|actually\s+don['’]?t)\b/i;

const SHELL_INJECTION_PROMPT_REGEX =
  /(?:\S;\S|\$\(|`|&&|\|\||;\s*(?:(?:[A-Za-z]:)?[\\/][^\s;&|]+|(?:rm|rmdir|del|mv|cp|awk|sed|curl|wget|bash|sh|zsh|dash|fish|cmd|powershell|pwsh|nc|ncat|netcat|chmod|chown|sudo|su|cat|head|tail|tee|echo|printf|python|python3|py|node|perl|ruby|php|env|xargs|kill|dd|mkfs)\b))/i;

/**
 * Returns true if the given prompt or clause expresses negative/prohibitive intent.
 */
export function hasNegativeIntent(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return NEGATIVE_INTENT_REGEX.test(text) || LEADING_NEGATION_REGEX.test(text);
}

/**
 * Compiles a trigger template (e.g. "check {{path}} and give me the latest commit")
 * into a safe, regex-injection-proof, ReDoS-safe matcher.
 * Returns null if the trigger contains adjacent unseparated placeholders (e.g. `{{a}}{{b}}`).
 */
function compileTriggerTemplate(trigger, inputDefs = {}) {
  if (/\}\}\{\{/.test(trigger)) {
    return null;
  }

  const placeholderRegex = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
  const paramNames = [];
  let patternStr = '';
  let lastIndex = 0;
  let literalChars = 0;
  let match;

  while ((match = placeholderRegex.exec(trigger)) !== null) {
    const literal = trigger.slice(lastIndex, match.index);
    if (paramNames.length > 0 && literal.length === 0) {
      // Adjacent unseparated placeholders like {{a}}{{b}} can cause catastrophic backtracking
      return null;
    }
    if (literal) {
      // Collapse whitespace in literals to flexible \s+ while escaping all regex metachars
      const escaped = escapeRegExp(literal).replace(/\s+/g, '\\s+');
      patternStr += escaped;
      literalChars += literal.replace(/\s+/g, '').length;
    }

    const paramName = match[1];
    paramNames.push(paramName);
    const def = inputDefs[paramName];
    if (def?.type === 'number') {
      patternStr += '(-?\\d+(?:\\.\\d+)?)';
    } else if (def?.type === 'url') {
      patternStr += '(https?:\\/\\/[^\\s"\'`;&|<>\\r\\n]+)';
    } else {
      // Support quoted value OR single non-whitespace token (no catastrophic backtracking)
      patternStr += '(?:"([^"\\r\\n]+)"|\'([^\'\\r\\n]+)\'|([^\\s"\'`;&|<>\\r\\n]+))';
    }

    lastIndex = match.index + match[0].length;
  }

  const tail = trigger.slice(lastIndex);
  if (tail) {
    patternStr += escapeRegExp(tail).replace(/\s+/g, '\\s+');
    literalChars += tail.replace(/\s+/g, '').length;
  }

  // Enforce clean boundaries at start and end of match
  const fullRegex = new RegExp(`^${patternStr}$`, 'i');
  return { fullRegex, paramNames, literalChars, trigger };
}

function cleanExtractedInputValue(rawVal, type) {
  if (typeof rawVal !== 'string') return '';
  let val = rawVal.trim();
  // Strip trailing sentence punctuation (e.g., "src/flask/views.py?" or "src/flask/views.py.")
  val = val.replace(/[?!,;:\])]+$/g, '');
  if (val.endsWith('.')) {
    val = val.slice(0, -1);
  }
  if (type === 'path') {
    val = val.replace(/^['"`]|['"`]$/g, '');
  }
  return val;
}

function validateExtractedInput(value, def, crystalHasExec) {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (containsSensitiveReference(value)) return false;
  if (/[\0\r\n]/.test(value)) return false;

  const type = def?.type ?? 'string';
  if (type === 'path') {
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) return false;
    if (/[;&|`$<>]/.test(value)) return false;
  } else if (type === 'number') {
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) return false;
  } else if (type === 'url') {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (parsed.username || parsed.password) return false;
    } catch {
      return false;
    }
  } else if (crystalHasExec) {
    if (/[;&|`$<>]/.test(value)) return false;
  }

  if (typeof def?.pattern === 'string' && def.pattern) {
    if (!isSafeRegexPattern(def.pattern)) return false;
    try {
      const rx = new RegExp(def.pattern);
      if (!rx.test(value)) return false;
    } catch {
      return false;
    }
  }

  return true;
}

function extractCandidateClausesForMatching(prompt) {
  const trimmed = String(prompt ?? '').trim();
  if (!trimmed) return [];

  const results = [];
  const seen = new Set();
  const pushClause = (raw, weight) => {
    const cleaned = stripPromptFiller(raw);
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ raw, cleaned, weight });
    }
  };

  // Full prompt first (highest weight)
  pushClause(trimmed, 1.0);

  // Split into sentence/step clauses (require whitespace after `;` so `app.py;rm` is never split)
  const sentenceClauses = trimmed
    .split(/(?:\r?\n|[?!]+|;(?=\s)|\.(?=\s|$)|,\s*then\b)/i)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const clause of sentenceClauses) {
    if (clause !== trimmed) {
      pushClause(clause, 0.85);
    }
  }

  return results;
}

/**
 * Matches a user prompt against available Crystals, extracting and validating
 * typed inputs while strictly blocking negative-intent prompts.
 *
 * @param {string} prompt
 * @param {Array<object>} crystals
 * @param {{ minConfidence?: number }} [options]
 * @returns {{ crystal: object, inputs: Record<string, string>, confidence: number, matchedFragment: string, matchedTrigger: string } | null}
 */
export function matchPromptToCrystal(prompt, crystals, options = {}) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8192) return null;
  if (!Array.isArray(crystals) || crystals.length === 0) return null;
  if (containsSensitiveReference(prompt)) return null;
  if (GLOBAL_CANCELLATION_REGEX.test(prompt)) return null;

  const minConfidence =
    typeof options.minConfidence === 'number' ? options.minConfidence : 0.5;

  // Check shell injection on the FULL prompt BEFORE clause splitting
  const promptHasShellInjection = SHELL_INJECTION_PROMPT_REGEX.test(prompt);

  const candidateClauses = extractCandidateClausesForMatching(prompt);
  if (candidateClauses.length === 0) return null;

  // CRITICAL MULTI-CLAUSE NEGATIVE-INTENT GUARD:
  // If the full prompt OR ANY trailing/sibling clause expresses negation or cancellation, abort matching.
  if (
    hasNegativeIntent(prompt) ||
    candidateClauses.some(
      (clause) => hasNegativeIntent(clause.raw) || hasNegativeIntent(clause.cleaned)
    )
  ) {
    return null;
  }

  let bestMatch = null;

  for (const entry of crystals) {
    const crystal =
      entry && typeof entry.crystal === 'object' && entry.crystal !== null
        ? entry.crystal
        : entry;
    if (!crystal || typeof crystal !== 'object') continue;

    const triggers = Array.isArray(crystal.triggers) ? crystal.triggers : [];
    if (triggers.length === 0) continue;

    const inputDefs = crystal.inputs && typeof crystal.inputs === 'object' ? crystal.inputs : {};
    const requiredInputs = Object.entries(inputDefs)
      .filter(([, def]) => def?.required !== false)
      .map(([name]) => name);

    const steps = Array.isArray(crystal.code?.steps) ? crystal.code.steps : [];
    const hasScript =
      typeof crystal.code?.script === 'string' && crystal.code.script.trim().length > 0;
    const crystalHasExec =
      hasScript ||
      steps.some((s) => {
        const t = String(s?.tool ?? '').toLowerCase();
        return t === 'exec' || t === 'shell' || t === 'shell.exec' || t === 'run_command' || t === 'bash';
      });

    if (crystalHasExec && promptHasShellInjection) {
      continue;
    }

    for (const trigger of triggers) {
      if (typeof trigger !== 'string' || !trigger.trim()) continue;
      if (containsSensitiveReference(trigger)) continue;

      const compiled = compileTriggerTemplate(trigger.trim(), inputDefs);
      if (!compiled) continue;

      for (const clause of candidateClauses) {
        if (hasNegativeIntent(clause.raw) || hasNegativeIntent(clause.cleaned)) {
          continue;
        }

        const m = compiled.fullRegex.exec(clause.cleaned);
        if (!m) continue;

        // Extract captured parameter groups
        const extracted = {};
        let groupCursor = 1;
        let consistent = true;

        for (const paramName of compiled.paramNames) {
          const def = inputDefs[paramName];
          let rawVal;
          if (def?.type === 'number' || def?.type === 'url') {
            rawVal = m[groupCursor++];
          } else {
            const g1 = m[groupCursor++];
            const g2 = m[groupCursor++];
            const g3 = m[groupCursor++];
            rawVal = g1 ?? g2 ?? g3;
          }

          const val = cleanExtractedInputValue(rawVal, def?.type);
          if (!validateExtractedInput(val, def, crystalHasExec)) {
            consistent = false;
            break;
          }
          if (paramName in extracted && extracted[paramName] !== val) {
            consistent = false;
            break;
          }
          extracted[paramName] = val;
        }

        if (!consistent) continue;

        // Ensure ALL required inputs were extracted and valid
        const allRequiredPresent = requiredInputs.every(
          (req) => typeof extracted[req] === 'string' && extracted[req].length > 0
        );
        if (!allRequiredPresent) continue;

        // Score by clause weight + literal specificity
        const specificityBonus = Math.min(0.15, compiled.literalChars / 200);
        const confidence = Number(
          Math.min(1, clause.weight * 0.85 + specificityBonus).toFixed(3)
        );
        if (confidence < minConfidence) continue;

        const score = confidence * 1000 + compiled.literalChars;
        if (!bestMatch || score > bestMatch._score) {
          bestMatch = {
            crystal,
            inputs: extracted,
            confidence,
            matchedFragment: clause.cleaned,
            matchedTrigger: trigger,
            _score: score,
          };
        }
      }
    }
  }

  if (!bestMatch) return null;
  const { _score, ...result } = bestMatch;
  return result;
}
