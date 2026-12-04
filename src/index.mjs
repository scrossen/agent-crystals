export {
  CRYSTAL_VERSION,
  VALID_INPUT_TYPES,
  VALID_TOOLS,
  scanForSecrets,
  containsSecret,
  scrubSecrets,
  scanValueForSecrets,
  scrubValue,
  canonicalize,
  crystalHash,
  validateCrystal,
  validateInputs,
  atomicWriteJson,
  saveCrystal,
  loadCrystal,
  ApprovalStore,
  WriteLockStore
} from "./crystal.mjs";

export {
  checkSourceFreshness,
  resolveConfinedPath,
  validateExecArgs,
  clearWriteLock,
  runCrystal
} from "./runner.mjs";

export {
  compileMarkdownFile,
  isReadOnlyKnowledgeCrystal
} from "./md-compiler.mjs";

export {
  REDACTED_SECRET,
  REDACTED_SENSITIVE_PATH,
  isSensitivePath,
  containsSecret as traceContainsSecret,
  scrubSecrets as traceScrubSecrets,
  TraceStore,
  extractTriggerFragments,
  mineCrystalCandidates,
  generateCompanionMarkdown,
  hasNegativeIntent,
  matchPromptToCrystal
} from "./trace-miner.mjs";
