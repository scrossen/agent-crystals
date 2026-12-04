import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  REDACTED_SECRET,
  REDACTED_SENSITIVE_PATH,
  TraceStore,
  containsSecret,
  extractTriggerFragments,
  generateCompanionMarkdown,
  hasNegativeIntent,
  isSensitivePath,
  matchPromptToCrystal,
  mineCrystalCandidates,
  scrubSecrets,
} from '../src/trace-miner.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-trace-miner-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('JIT Prompt-Fragment -> Tool-Call Subsequence Miner & Auto-Crystallizer', () => {
  // -------------------------------------------------------------------------
  // Test 1: The Real Flask Benchmark Scenario — Noisy Raw Traces!
  // -------------------------------------------------------------------------
  it('Test 1: mines 3-step Flask workflow across noisy exploratory turns, unifies path param, extracts checks/data/triggers, and matches new prompt', () => {
    const traces = [
      {
        turnId: 'flask-1',
        timestamp: '2026-12-03T10:00:00Z',
        prompt: 'Hey can you check src/flask/app.py and give me the latest commit?',
        calls: [
          // 2 exploratory calls before core steps
          { tool: 'listFiles', args: { path: 'src' }, ok: true },
          { tool: 'grep', args: { pattern: 'Flask', path: 'src/flask' }, ok: true },
          // 3 core steps
          { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
          {
            tool: 'exec',
            args: { command: 'python -m py_compile src/flask/app.py' },
            ok: true,
            exitCode: 0,
          },
          {
            tool: 'git',
            args: { args: ['log', '-n', '1', '--oneline', 'src/flask/app.py'] },
            ok: true,
          },
          // 2 trailing exploratory reads
          { tool: 'readFile', args: { path: 'README.md' }, ok: true },
          { tool: 'readFile', args: { path: 'CHANGES.rst' }, ok: true },
        ],
        succeeded: true,
      },
      {
        turnId: 'flask-2',
        timestamp: '2026-12-03T10:05:00Z',
        prompt: 'Please check src/flask/blueprints.py and give me the latest commit',
        calls: [
          // 6 DIFFERENT noisy exploratory calls wrapped around the 3 core steps
          { tool: 'listFiles', args: { path: 'tests' }, ok: true },
          { tool: 'readFile', args: { path: 'src/flask/cli.py' }, ok: true },
          // Core step 1
          { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
          // Interleaved noise between step 1 and step 2
          { tool: 'grep', args: { pattern: 'Blueprint', path: 'tests' }, ok: true },
          { tool: 'readFile', args: { path: 'src/flask/typing.py' }, ok: true },
          // Core step 2
          {
            tool: 'exec',
            args: { command: 'python -m py_compile src/flask/blueprints.py' },
            ok: true,
            exitCode: 0,
          },
          // Interleaved noise between step 2 and step 3
          { tool: 'listFiles', args: { path: 'docs' }, ok: true },
          // Core step 3
          {
            tool: 'git',
            args: { args: ['log', '-n', '1', '--oneline', 'src/flask/blueprints.py'] },
            ok: true,
          },
          // Trailing noise
          { tool: 'readFile', args: { path: 'docs/index.rst' }, ok: true },
        ],
        succeeded: true,
      },
    ];

    const candidates = mineCrystalCandidates(traces);
    assert.equal(candidates.length, 1, 'Expected exactly 1 mined Flask candidate');

    const candidate = candidates[0];
    const crystal = candidate.crystal;

    assert.equal(crystal.crystal, '0.2');
    assert.equal(crystal.source, null);
    assert.equal(crystal.writes, false);
    assert.equal(crystal.confirm, false);
    assert.equal(candidate.support, 2);

    // Exactly the 3 core steps discovered without manual projection
    assert.equal(crystal.code.steps.length, 3);
    assert.equal(crystal.code.steps[0].tool, 'readFile');
    assert.deepEqual(crystal.code.steps[0].args, { path: 'pyproject.toml' });

    assert.equal(crystal.code.steps[1].tool, 'exec');
    assert.equal(
      crystal.code.steps[1].args.command,
      'python -m py_compile {{path}}'
    );

    assert.equal(crystal.code.steps[2].tool, 'git');
    assert.deepEqual(crystal.code.steps[2].args.args, [
      'log',
      '-n',
      '1',
      '--oneline',
      '{{path}}',
    ]);

    // ONE unified shared `path` parameter
    assert.deepEqual(Object.keys(crystal.inputs), ['path']);
    assert.equal(crystal.inputs.path.type, 'path');
    assert.equal(crystal.inputs.path.required, true);
    assert.deepEqual(crystal.inputs.path.examples, [
      'src/flask/app.py',
      'src/flask/blueprints.py',
    ]);

    // Constant pyproject.toml in both checks and data
    assert.deepEqual(crystal.checks, [{ fileExists: 'pyproject.toml' }]);
    assert.ok(
      Array.isArray(crystal.data.files) &&
        crystal.data.files.includes('pyproject.toml'),
      'Expected pyproject.toml in crystal.data.files'
    );

    // Clean extracted trigger fragments
    assert.ok(
      crystal.triggers.includes('check {{path}} and give me the latest commit'),
      `Unexpected triggers: ${JSON.stringify(crystal.triggers)}`
    );
    assert.ok(
      crystal.triggers.includes('check {{path}}'),
      `Expected short alias trigger in ${JSON.stringify(crystal.triggers)}`
    );

    // Runtime matching on a brand-new file
    const match = matchPromptToCrystal(
      'Check src/flask/views.py and give me the latest commit',
      [crystal]
    );
    assert.ok(match, 'Expected matchPromptToCrystal to match');
    assert.equal(match.crystal, crystal);
    assert.deepEqual(match.inputs, { path: 'src/flask/views.py' });
    assert.ok(match.confidence >= 0.85, `Expected high confidence, got ${match.confidence}`);

    // Short alias also matches cleanly
    const shortMatch = matchPromptToCrystal('Please check src/flask/sessions.py?', [
      crystal,
    ]);
    assert.ok(shortMatch, 'Expected short alias to match');
    assert.deepEqual(shortMatch.inputs, { path: 'src/flask/sessions.py' });
  });

  // -------------------------------------------------------------------------
  // Test 2: Negative-Intent Safety
  // -------------------------------------------------------------------------
  it('Test 2: strictly blocks negated prompts in matchPromptToCrystal', () => {
    const crystal = {
      crystal: '0.2',
      name: 'check-flask-file',
      description: 'Check file and latest commit',
      source: null,
      triggers: [
        'check {{path}} and give me the latest commit',
        'check {{path}}',
      ],
      inputs: {
        path: { type: 'path', required: true },
      },
      checks: [{ fileExists: 'pyproject.toml' }],
      data: { files: ['pyproject.toml'] },
      code: {
        steps: [
          { id: 'step-1', tool: 'exec', args: { command: 'python -m py_compile {{path}}' } },
        ],
      },
      writes: false,
      confirm: false,
    };

    const negatedPrompts = [
      "don't check src/flask/views.py",
      "Don't check src/flask/views.py and give me the latest commit",
      'do not check src/flask/views.py',
      'skip check src/flask/views.py',
      'never check src/flask/views.py',
      'please avoid checking src/flask/views.py',
      'without checking src/flask/views.py',
      'check src/flask/views.py without running git',
      'no need to check src/flask/views.py',
      'not check src/flask/views.py',
    ];

    for (const p of negatedPrompts) {
      const m = matchPromptToCrystal(p, [crystal]);
      assert.equal(m, null, `Negated prompt MUST NOT match: "${p}"`);
    }

    // Also must not hijack an unrelated compound destructive request
    const compoundDestructive = matchPromptToCrystal(
      'Check src/flask/views.py and delete the database',
      [crystal]
    );
    assert.equal(
      compoundDestructive,
      null,
      'Short alias must not hijack compound prompt with unrelated extra action'
    );
  });

  // -------------------------------------------------------------------------
  // Test 3: Zero-Secret & Sensitive Path Filtering
  // -------------------------------------------------------------------------
  it('Test 3: scrubs secrets and sensitive paths in TraceStore and NEVER mines them into a Crystal', () => {
    withTempDir((tmpDir) => {
      const store = new TraceStore({ rootDir: tmpDir });

      const ghToken = 'ghp_1234567890abcdef1234567890abcdef1234';
      const skToken = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
      const awsKey = 'AKIAIOSFODNN7EXAMPLE';

      const secretTraces = [
        {
          turnId: 'sec-1',
          prompt: `Deploy using token ${ghToken} and read .env`,
          calls: [
            { tool: 'readFile', args: { path: '.env' }, output: `API_KEY=${skToken}`, ok: true },
            { tool: 'readFile', args: { path: '.git/config' }, ok: true },
            {
              tool: 'exec',
              args: { command: `curl -H "Authorization: Bearer ${skToken}" https://api.example.com/v1` },
              ok: true,
              exitCode: 0,
            },
            {
              tool: 'exec',
              args: { command: `aws s3 ls --key ${awsKey} password=SuperSecret99!` },
              ok: true,
              exitCode: 0,
            },
          ],
          succeeded: true,
        },
        {
          turnId: 'sec-2',
          prompt: `Deploy using token ${ghToken} and read .env`,
          calls: [
            { tool: 'readFile', args: { path: '.env' }, output: `API_KEY=${skToken}`, ok: true },
            { tool: 'readFile', args: { path: '.git/config' }, ok: true },
            {
              tool: 'exec',
              args: { command: `curl -H "Authorization: Bearer ${skToken}" https://api.example.com/v1` },
              ok: true,
              exitCode: 0,
            },
            {
              tool: 'exec',
              args: { command: `aws s3 ls --key ${awsKey} password=SuperSecret99!` },
              ok: true,
              exitCode: 0,
            },
          ],
          succeeded: true,
        },
      ];

      for (const t of secretTraces) {
        store.record(t);
      }

      // Verify persisted JSONL file has ZERO raw secrets or sensitive paths
      const rawDisk = fs.readFileSync(store.filePath, 'utf8');
      assert.ok(!rawDisk.includes(ghToken), 'ghp_ token leaked to TraceStore!');
      assert.ok(!rawDisk.includes(skToken), 'sk- token leaked to TraceStore!');
      assert.ok(!rawDisk.includes(awsKey), 'AKIA key leaked to TraceStore!');
      assert.ok(!rawDisk.includes('SuperSecret99!'), 'password= leaked to TraceStore!');
      assert.ok(!rawDisk.includes('.env'), '.env path leaked to TraceStore!');
      assert.ok(!rawDisk.includes('.git/config'), '.git/config path leaked to TraceStore!');
      assert.ok(rawDisk.includes(REDACTED_SECRET));
      assert.ok(rawDisk.includes(REDACTED_SENSITIVE_PATH));

      // Mining from persisted scrubbed traces MUST yield 0 candidates
      const fromStore = mineCrystalCandidates(store.readAll());
      assert.equal(fromStore.length, 0, 'Scrubbed secret traces must NEVER be mined');

      // Mining from raw unscrubbed in-memory traces MUST ALSO yield 0 candidates
      const fromRaw = mineCrystalCandidates(secretTraces);
      assert.equal(fromRaw.length, 0, 'Raw secret/sensitive traces must NEVER be mined');

      // Even if a prompt is clean, sensitive path calls (.env, .git/config) must never be mined
      const cleanPromptSensitiveCalls = [
        {
          turnId: 'env-1',
          prompt: 'Load local settings and verify config',
          calls: [
            { tool: 'readFile', args: { path: '.env.local' }, ok: true },
            { tool: 'readFile', args: { path: '.git/config' }, ok: true },
          ],
          succeeded: true,
        },
        {
          turnId: 'env-2',
          prompt: 'Load local settings and verify config',
          calls: [
            { tool: 'readFile', args: { path: '.env.local' }, ok: true },
            { tool: 'readFile', args: { path: '.git/config' }, ok: true },
          ],
          succeeded: true,
        },
      ];
      assert.equal(mineCrystalCandidates(cleanPromptSensitiveCalls).length, 0);
    });
  });

  // -------------------------------------------------------------------------
  // Test 4: Multi-Task Separation
  // -------------------------------------------------------------------------
  it('Test 4: separates mixed Task A + Task B traces cleanly without cross-contamination and ignores 1-off / failed turns', () => {
    const mixedTraces = [
      // Task A turn 1
      {
        turnId: 'a-1',
        prompt: 'Check src/flask/app.py and give me the latest commit',
        calls: [
          { tool: 'listFiles', args: { path: 'src' }, ok: true },
          { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
          // Failed call inside a succeeded turn must be ignored!
          { tool: 'exec', args: { command: 'python -m py_compile typo.py' }, ok: false, exitCode: 1 },
          { tool: 'exec', args: { command: 'python -m py_compile src/flask/app.py' }, ok: true, exitCode: 0 },
          { tool: 'git', args: { args: ['log', '-n', '1', '--oneline', 'src/flask/app.py'] }, ok: true },
        ],
        succeeded: true,
      },
      // Task B turn 1
      {
        turnId: 'b-1',
        prompt: 'Please run tests and build the app',
        calls: [
          { tool: 'readFile', args: { path: 'package.json' }, ok: true },
          { tool: 'exec', args: { command: 'npm test' }, ok: true, exitCode: 0 },
          { tool: 'exec', args: { command: 'npm run build' }, ok: true, exitCode: 0 },
        ],
        succeeded: true,
      },
      // Unrelated one-off turn (must NOT be mined)
      {
        turnId: 'one-off-1',
        prompt: 'Show the license and python version',
        calls: [
          { tool: 'readFile', args: { path: 'LICENSE' }, ok: true },
          { tool: 'exec', args: { command: 'python --version' }, ok: true, exitCode: 0 },
        ],
        succeeded: true,
      },
      // Failed turn (must be completely ignored)
      {
        turnId: 'failed-1',
        prompt: 'Show the license and python version',
        calls: [
          { tool: 'readFile', args: { path: 'LICENSE' }, ok: true },
          { tool: 'exec', args: { command: 'python --version' }, ok: true, exitCode: 0 },
        ],
        succeeded: false,
      },
      // Task B turn 2 (with extra noise)
      {
        turnId: 'b-2',
        prompt: 'Can you run tests and build the app?',
        calls: [
          { tool: 'listFiles', args: { path: 'dist' }, ok: true },
          { tool: 'readFile', args: { path: 'package.json' }, ok: true },
          { tool: 'grep', args: { pattern: 'export', path: 'src' }, ok: true },
          { tool: 'exec', args: { command: 'npm test' }, ok: true, exitCode: 0 },
          { tool: 'exec', args: { command: 'npm run build' }, ok: true, exitCode: 0 },
        ],
        succeeded: true,
      },
      // Task A turn 2
      {
        turnId: 'a-2',
        prompt: 'Hey check src/flask/blueprints.py and give me the latest commit',
        calls: [
          { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
          { tool: 'exec', args: { command: 'python -m py_compile src/flask/blueprints.py' }, ok: true, exitCode: 0 },
          { tool: 'git', args: { args: ['log', '-n', '1', '--oneline', 'src/flask/blueprints.py'] }, ok: true },
        ],
        succeeded: true,
      },
    ];

    const candidates = mineCrystalCandidates(mixedTraces);
    assert.equal(candidates.length, 2, `Expected 2 distinct tasks, got ${candidates.length}`);

    const taskA = candidates.find((c) =>
      c.crystal.code.steps.some((s) => s.args?.command?.includes('py_compile'))
    );
    const taskB = candidates.find((c) =>
      c.crystal.code.steps.some((s) => s.args?.command === 'npm test')
    );

    assert.ok(taskA, 'Task A (Flask check) should be mined');
    assert.ok(taskB, 'Task B (npm test + build) should be mined');

    // No cross-contamination between Task A and Task B
    assert.deepEqual(taskA.turnIds.sort(), ['a-1', 'a-2']);
    assert.deepEqual(taskB.turnIds.sort(), ['b-1', 'b-2']);
    assert.equal(taskA.crystal.code.steps.length, 3);
    assert.equal(taskB.crystal.code.steps.length, 3);
    assert.deepEqual(taskB.crystal.checks, [{ fileExists: 'package.json' }]);

    // Runtime matcher routes prompts to the right crystal
    const allCrystals = candidates.map((c) => c.crystal);
    const matchA = matchPromptToCrystal(
      'Check src/flask/config.py and give me the latest commit',
      allCrystals
    );
    assert.equal(matchA?.crystal, taskA.crystal);
    assert.deepEqual(matchA?.inputs, { path: 'src/flask/config.py' });

    const matchB = matchPromptToCrystal('Run tests and build the app', allCrystals);
    assert.equal(matchB?.crystal, taskB.crystal);
    assert.deepEqual(matchB?.inputs, {});
  });

  // -------------------------------------------------------------------------
  // Test 5: Companion .md Generation + Bounded TraceStore Persistence
  // -------------------------------------------------------------------------
  it('Test 5: TraceStore persists bounded JSONL cleanly and generateCompanionMarkdown renders readable Markdown', () => {
    withTempDir((tmpDir) => {
      const store = new TraceStore({ rootDir: tmpDir, maxEntries: 5 });

      for (let i = 1; i <= 8; i++) {
        store.record({
          turnId: `t-${i}`,
          prompt: `Run check on src/mod_${i}.py`,
          calls: [
            { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
            { tool: 'exec', args: { command: `python -m py_compile src/mod_${i}.py` }, ok: true, exitCode: 0 },
          ],
          succeeded: true,
        });
      }

      // Bounded to maxEntries (last 5 turns: t-4..t-8)
      const loaded = store.readAll();
      assert.equal(loaded.length, 5);
      assert.deepEqual(
        loaded.map((t) => t.turnId),
        ['t-4', 't-5', 't-6', 't-7', 't-8']
      );

      // No leftover .tmp files in .crystals/
      const filesInDir = fs.readdirSync(path.dirname(store.filePath));
      assert.deepEqual(filesInDir, ['traces.jsonl']);

      // Corrupt line resilience
      fs.appendFileSync(store.filePath, '{not valid json\n', 'utf8');
      assert.equal(store.readAll().length, 5);

      // Mine from persisted store & inspect companion Markdown
      const candidates = mineCrystalCandidates(store.readAll());
      assert.equal(candidates.length, 1);

      const md = generateCompanionMarkdown(candidates[0].crystal);
      assert.ok(md.startsWith('---\n'), 'Markdown should start with YAML frontmatter');
      assert.ok(md.includes('crystal: "0.2"'));
      assert.ok(md.includes('## Triggers'));
      assert.ok(md.includes('run check on {{path}}'));
      assert.ok(md.includes('## Checks'));
      assert.ok(md.includes('- [ ] `fileExists`: `pyproject.toml`'));
      assert.ok(md.includes('## Steps'));
      assert.ok(md.includes('```sh\npython -m py_compile {{path}}\n```'));
    });
  });

  // -------------------------------------------------------------------------
  // Test 6: Adversarial Self-Review Edge Cases
  // -------------------------------------------------------------------------
  it('Test 6: handles empty prompts, regex injection, overlapping params, shell/path injection, and mutating workflows safely', () => {
    // 6a. Empty / invalid inputs
    assert.deepEqual(mineCrystalCandidates([]), []);
    assert.deepEqual(mineCrystalCandidates(null), []);
    assert.deepEqual(extractTriggerFragments([], []), []);
    assert.equal(matchPromptToCrystal('', []), null);
    assert.equal(matchPromptToCrystal('   ', [{ triggers: ['check {{path}}'] }]), null);
    assert.equal(matchPromptToCrystal(null, [{ triggers: ['check {{path}}'] }]), null);

    // 6b. Regex metacharacters in trigger templates MUST NOT cause regex injection or crash
    const regexyCrystal = {
      crystal: '0.2',
      name: 'price-check',
      triggers: ['run (test)+ [v1.0] $check {{target}}'],
      inputs: { target: { type: 'string', required: true } },
      checks: [],
      data: {},
      code: { steps: [{ id: 'step-1', tool: 'exec', args: { command: 'echo {{target}}' } }] },
      writes: false,
      confirm: false,
    };
    const exactMetaMatch = matchPromptToCrystal(
      'run (test)+ [v1.0] $check billing-unit',
      [regexyCrystal]
    );
    assert.ok(exactMetaMatch);
    assert.deepEqual(exactMetaMatch.inputs, { target: 'billing-unit' });

    // Must NOT match via unescaped regex semantics like "run testtest v $check ..."
    const bogusMetaMatch = matchPromptToCrystal(
      'run testtest v $check billing-unit',
      [regexyCrystal]
    );
    assert.equal(bogusMetaMatch, null);

    // 6c. Overlapping parameter values in prompt substitution (longer value must win)
    const frags = extractTriggerFragments(
      [
        'Compare src/flask/app.py inside src/flask',
        'Compare src/flask/views.py inside src/flask_ext',
      ],
      [
        { dir: 'src/flask', file: 'src/flask/app.py' },
        { dir: 'src/flask_ext', file: 'src/flask/views.py' },
      ],
      { requiredParams: ['dir', 'file'] }
    );
    assert.ok(
      frags.includes('compare {{file}} inside {{dir}}'),
      `Expected clean non-overlapping substitution, got ${JSON.stringify(frags)}`
    );

    // 6d. Path traversal & shell injection MUST be rejected at match time
    const execPathCrystal = {
      crystal: '0.2',
      name: 'compile-file',
      triggers: ['compile {{path}}'],
      inputs: { path: { type: 'path', required: true } },
      checks: [],
      data: {},
      code: {
        steps: [
          { id: 'step-1', tool: 'exec', args: { command: 'python -m py_compile {{path}}' } },
        ],
      },
      writes: false,
      confirm: false,
    };
    assert.equal(matchPromptToCrystal('compile ../../etc/passwd', [execPathCrystal]), null);
    assert.equal(matchPromptToCrystal('compile .env', [execPathCrystal]), null);
    assert.equal(matchPromptToCrystal('compile .git/config', [execPathCrystal]), null);
    assert.equal(matchPromptToCrystal('compile app.py;rm -rf /', [execPathCrystal]), null);
    assert.equal(matchPromptToCrystal('compile $(whoami)', [execPathCrystal]), null);

    // 6e. Non-path hyphenated entity unification (billing-unit vs auth-unit) + writes/confirm inference
    const deployTraces = [
      {
        turnId: 'd-1',
        prompt: 'Deploy billing-unit and check status',
        calls: [
          { tool: 'exec', args: { command: 'deploy billing-unit' }, ok: true, exitCode: 0 },
          { tool: 'exec', args: { command: 'status billing-unit' }, ok: true, exitCode: 0 },
        ],
        succeeded: true,
      },
      {
        turnId: 'd-2',
        prompt: 'Please deploy auth-unit and check status',
        calls: [
          { tool: 'exec', args: { command: 'deploy auth-unit' }, ok: true, exitCode: 0 },
          { tool: 'exec', args: { command: 'status auth-unit' }, ok: true, exitCode: 0 },
        ],
        succeeded: true,
      },
    ];
    const deployCands = mineCrystalCandidates(deployTraces);
    assert.equal(deployCands.length, 1);
    assert.equal(deployCands[0].crystal.writes, true);
    assert.equal(deployCands[0].crystal.confirm, true);
    assert.deepEqual(Object.keys(deployCands[0].crystal.inputs), ['target']);
    const deployMatch = matchPromptToCrystal('Deploy payments-unit and check status', [
      deployCands[0].crystal,
    ]);
    assert.ok(deployMatch);
    assert.deepEqual(deployMatch.inputs, { target: 'payments-unit' });

    // 6f. Repeated placeholder in same trigger requires identical extracted value
    const dupPlaceholderCrystal = {
      crystal: '0.2',
      name: 'mirror',
      triggers: ['mirror {{target}} to {{target}}'],
      inputs: { target: { type: 'string', required: true } },
      checks: [],
      data: {},
      code: { steps: [] },
      writes: false,
      confirm: false,
    };
    assert.ok(matchPromptToCrystal('mirror alpha to alpha', [dupPlaceholderCrystal]));
    assert.equal(matchPromptToCrystal('mirror alpha to beta', [dupPlaceholderCrystal]), null);

    // 6g. Helper predicates sanity checks
    assert.equal(isSensitivePath('.env'), true);
    assert.equal(isSensitivePath('config/.env.production'), true);
    assert.equal(isSensitivePath('.git/config'), true);
    assert.equal(isSensitivePath('.git\\config'), true);
    assert.equal(isSensitivePath('C:\\project\\.env'), true);
    assert.equal(isSensitivePath('src/env_config.py'), false);
    assert.equal(isSensitivePath('pyproject.toml'), false);
    assert.equal(containsSecret('ghp_1234567890abcdef1234567890'), true);
    assert.equal(containsSecret('normal text'), false);
    assert.equal(hasNegativeIntent("don't run tests"), true);
    assert.equal(hasNegativeIntent('run tests'), false);
    assert.ok(!scrubSecrets({ a: 'Bearer supersecrettoken12345' }).a.includes('supersecrettoken12345'));
    assert.ok(!scrubSecrets('postgres://admin:TopSecret42@db.internal/app').includes('TopSecret42'));
    assert.ok(!scrubSecrets('cli --password MyCliPassword99').includes('MyCliPassword99'));
    assert.ok(
      !scrubSecrets('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c')
        .includes('eyJhbGci')
    );

    // 6h. Spaced semicolon shell injection & trailing cancellation MUST be rejected
    assert.equal(matchPromptToCrystal('compile app.py; rm -rf /', [execPathCrystal]), null);
    assert.equal(matchPromptToCrystal('compile app.py && whoami', [execPathCrystal]), null);
    assert.equal(matchPromptToCrystal("compile src/app.py? No, don't!", [execPathCrystal]), null);
    assert.equal(matchPromptToCrystal('compile src/app.py, actually never mind', [execPathCrystal]), null);
  });

  // -------------------------------------------------------------------------
  // Test 7: Subsumption Generalization & TraceStore maxEntries=1 Edge Case
  // -------------------------------------------------------------------------
  it('Test 7: subsumes overfit constant candidates under generalized parameterized crystal and handles TraceStore maxEntries=1', () => {
    // 2 turns with identical file + 1 turn with a different file -> should produce 1 generalized crystal (support 3)
    const traces = [
      {
        turnId: 'g-1',
        prompt: 'Check src/flask/app.py and give me the latest commit',
        calls: [
          { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
          { tool: 'exec', args: { command: 'python -m py_compile src/flask/app.py' }, ok: true, exitCode: 0 },
          { tool: 'git', args: { args: ['log', '-n', '1', '--oneline', 'src/flask/app.py'] }, ok: true },
        ],
        succeeded: true,
      },
      {
        turnId: 'g-2',
        prompt: 'Check src/flask/app.py and give me the latest commit',
        calls: [
          { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
          { tool: 'exec', args: { command: 'python -m py_compile src/flask/app.py' }, ok: true, exitCode: 0 },
          { tool: 'git', args: { args: ['log', '-n', '1', '--oneline', 'src/flask/app.py'] }, ok: true },
        ],
        succeeded: true,
      },
      {
        turnId: 'g-3',
        prompt: 'Check src/flask/blueprints.py and give me the latest commit',
        calls: [
          { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
          { tool: 'exec', args: { command: 'python -m py_compile src/flask/blueprints.py' }, ok: true, exitCode: 0 },
          { tool: 'git', args: { args: ['log', '-n', '1', '--oneline', 'src/flask/blueprints.py'] }, ok: true },
        ],
        succeeded: true,
      },
    ];

    const cands = mineCrystalCandidates(traces);
    assert.equal(cands.length, 1, 'Parameterized 3-turn crystal must subsume 2-turn constant duplicate');
    assert.equal(cands[0].support, 3);
    assert.deepEqual(Object.keys(cands[0].crystal.inputs), ['path']);

    // TraceStore maxEntries === 1 edge case (slice(-0) trap!)
    withTempDir((tmpDir) => {
      const store = new TraceStore({ rootDir: tmpDir, maxEntries: 1 });
      assert.equal(store.filePath, path.join(tmpDir, '.crystals', 'state', 'traces.jsonl'));
      store.record({ turnId: 'only-1', prompt: 'first', calls: [], succeeded: true });
      store.record({ turnId: 'only-2', prompt: 'second', calls: [], succeeded: true });
      store.record({ turnId: 'only-3', prompt: 'third', calls: [], succeeded: true });
      const entries = store.readAll();
      assert.equal(entries.length, 1);
      assert.equal(entries[0].turnId, 'only-3');
    });
  });

  // -------------------------------------------------------------------------
  // Test 8: Carbon Security Audit Hardening Regressions (#6, #8, #10)
  // -------------------------------------------------------------------------
  it('Test 8: enforces multi-clause negative intent, code.script exec guard, ReDoS guard, secret key/value scrubbing, sensitive .crystals/.git paths, and miner tool/git/fileExists hardening', () => {
    // 8a. Multi-clause negative intent (trailing/sibling negation & cancellation clauses)
    const checkCrystal = {
      crystal: '0.2',
      name: 'check-file',
      description: 'Check a python file',
      source: null,
      triggers: ['check {{path}}'],
      inputs: { path: { type: 'path', required: true } },
      checks: [],
      data: {},
      code: { steps: [{ id: 'step-1', tool: 'readFile', args: { path: '{{path}}' } }] },
      writes: false,
      confirm: false,
    };

    for (const cancelled of [
      'check src/app.py. Wait, stop and cancel',
      'check src/app.py. No.',
      'check src/app.py; nope',
      'check src/app.py; abort!',
      'check src/app.py. Never mind',
    ]) {
      assert.equal(
        matchPromptToCrystal(cancelled, [checkCrystal]),
        null,
        `Multi-clause negative intent MUST return null: "${cancelled}"`
      );
    }
    // Positive prompt still matches cleanly (and words like "node" are not false-flagged as "no")
    assert.deepEqual(
      matchPromptToCrystal('check node_modules/pkg.js', [checkCrystal])?.inputs,
      { path: 'node_modules/pkg.js' }
    );

    // 8b. code.script exec guard + tightened SHELL_INJECTION_PROMPT_REGEX before clause splitting
    const scriptCrystal = {
      crystal: '0.2',
      name: 'script-check',
      description: 'Run script check',
      source: null,
      triggers: ['check {{target}}'],
      inputs: { target: { type: 'string', required: true } },
      checks: [],
      data: {},
      code: { script: 'return { ok: true, result: inputs.target };' },
      writes: false,
      confirm: false,
    };

    for (const injected of [
      'check "foo;echo"',
      'check foo; /bin/sh',
      'check foo; mv a b',
      'check foo; cp a b',
      'check foo; awk 1',
      'check foo && whoami',
    ]) {
      assert.equal(
        matchPromptToCrystal(injected, [scriptCrystal]),
        null,
        `code.script crystal MUST reject shell-injected prompt: "${injected}"`
      );
    }
    assert.deepEqual(
      matchPromptToCrystal('check billing-unit', [scriptCrystal])?.inputs,
      { target: 'billing-unit' }
    );

    // 8c. ReDoS guard: adjacent placeholders {{a}}{{b}} and unsafe/non-RE2 def.pattern regexes
    const adjCrystal = {
      crystal: '0.2',
      name: 'adjacent-placeholders',
      description: 'Unsafe adjacent trigger',
      source: null,
      triggers: ['run {{a}}{{b}}'],
      inputs: {
        a: { type: 'string', required: true },
        b: { type: 'string', required: true },
      },
      checks: [],
      data: {},
      code: { steps: [{ id: 'step-1', tool: 'readFile', args: { path: 'README.md' } }] },
      writes: false,
      confirm: false,
    };
    assert.equal(matchPromptToCrystal('run foobar', [adjCrystal]), null);

    const unsafePatterns = [
      '^(a+)+$',
      '^(a*)*$',
      '^(a|aa)+$',
      '^(?=foo)bar$',
      '^(?<=foo)bar$',
      '^([a-z]+)\\1$',
      '^(?<x>[a-z]+)\\k<x>$',
      '^([a-z]+){2,}$',
    ];
    for (const badPattern of unsafePatterns) {
      const badPatCrystal = {
        crystal: '0.2',
        name: 'redos-test',
        description: 'Unsafe pattern',
        source: null,
        triggers: ['scan {{val}}'],
        inputs: { val: { type: 'string', required: true, pattern: badPattern } },
        checks: [],
        data: {},
        code: { steps: [{ id: 'step-1', tool: 'readFile', args: { path: 'README.md' } }] },
        writes: false,
        confirm: false,
      };
      assert.equal(
        matchPromptToCrystal('scan aaaa', [badPatCrystal]),
        null,
        `Unsafe regex pattern MUST be rejected: ${badPattern}`
      );
    }

    // 8d. Secret scrubbing: object keys, SUSPICIOUS_KEY_RE, -u user:pass, quoted --password, proto keys, .crystals/ & .git/
    const ghKey = 'ghp_1234567890abcdef1234567890abcdef1234';
    const rawObj = JSON.parse(
      `{"${ghKey}":"val","api_key":"opaque","__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","cmd":"curl -u admin:SuperPass123 --password \\"my secret pass\\" https://example.com"}`
    );
    assert.equal(containsSecret({ api_key: 'opaque' }), true);
    assert.equal(containsSecret({ [ghKey]: 'val' }), true);
    assert.equal(containsSecret('curl -u admin:SuperPass123 https://example.com'), true);
    assert.equal(containsSecret('cli --password "my secret pass"'), true);

    const scrubbed = scrubSecrets(rawObj);
    const serializedScrubbed = JSON.stringify(scrubbed);
    assert.equal(serializedScrubbed.includes(ghKey), false, 'Secret object key leaked!');
    assert.equal(serializedScrubbed.includes('opaque'), false, 'SUSPICIOUS_KEY_RE value leaked!');
    assert.equal(serializedScrubbed.includes('SuperPass123'), false, '-u user:pass leaked!');
    assert.equal(serializedScrubbed.includes('my secret pass'), false, 'Quoted --password leaked!');
    assert.equal(Object.prototype.hasOwnProperty.call(scrubbed, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(scrubbed, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(scrubbed, 'prototype'), false);

    // .crystals/ and ALL .git/ paths blocked (while .gitignore stays allowed)
    for (const sens of [
      '.crystals',
      '.crystals/state/approvals.json',
      '.crystals\\foo.crystal.json',
      'sub/.crystals/bar.crystal.json',
      '.git',
      '.git/HEAD',
      '.git/hooks/pre-commit',
      'repo/.git/index',
    ]) {
      assert.equal(isSensitivePath(sens), true, `Expected sensitive path to be blocked: ${sens}`);
    }
    assert.equal(isSensitivePath('.gitignore'), false);

    withTempDir((tmpDir) => {
      const store = new TraceStore({ rootDir: tmpDir });
      assert.equal(store.filePath, path.join(tmpDir, '.crystals', 'state', 'traces.jsonl'));
      store.record({
        turnId: 'audit-sec',
        prompt: 'Inspect .crystals/state/approvals.json and .git/HEAD',
        calls: [
          {
            tool: 'exec',
            args: {
              command: 'curl -u admin:TopSecret99 --password "my secret pass" https://example.com',
              api_key: 'opaque',
              [ghKey]: 'secret-in-key',
            },
            ok: true,
          },
          { tool: 'readFile', args: { path: '.crystals/state/approvals.json' }, ok: true },
          { tool: 'readFile', args: { path: '.git/HEAD' }, ok: true },
        ],
        succeeded: true,
      });
      const rawDisk = fs.readFileSync(store.filePath, 'utf8');
      assert.equal(rawDisk.includes('TopSecret99'), false);
      assert.equal(rawDisk.includes('my secret pass'), false);
      assert.equal(rawDisk.includes('opaque'), false);
      assert.equal(rawDisk.includes(ghKey), false);
      assert.equal(rawDisk.includes('approvals.json'), false);
      assert.equal(rawDisk.includes('.git/HEAD'), false);
    });

    // 8e. Miner tool normalization, grep skipping, safe fileExists, & git/exec mutating detection
    const normTraces = [
      {
        turnId: 'norm-1',
        prompt: 'Audit src/a.py and commit with pager off',
        calls: [
          { tool: 'grep', args: { pattern: 'TODO', path: 'src' }, ok: true },
          { tool: 'read_file', args: { path: '../outside.txt' }, ok: true },
          { tool: 'read_file', args: { path: 'pyproject.toml' }, ok: true },
          { tool: 'shell.exec', args: { cmd: 'python -m py_compile src/a.py' }, ok: true, exitCode: 0 },
          { tool: 'git', args: { args: ['--no-pager', 'commit', '-m', 'src/a.py'] }, ok: true },
        ],
        succeeded: true,
      },
      {
        turnId: 'norm-2',
        prompt: 'Audit src/b.py and commit with pager off',
        calls: [
          { tool: 'grep', args: { pattern: 'TODO', path: 'src' }, ok: true },
          { tool: 'read_file', args: { path: '../outside.txt' }, ok: true },
          { tool: 'readFile', args: { path: 'pyproject.toml' }, ok: true },
          { tool: 'run_command', args: { command: 'python -m py_compile src/b.py' }, ok: true, exitCode: 0 },
          { tool: 'git', args: { args: ['--no-pager', 'commit', '-m', 'src/b.py'] }, ok: true },
        ],
        succeeded: true,
      },
    ];
    const normCands = mineCrystalCandidates(normTraces);
    assert.equal(normCands.length, 1);
    const normCrystal = normCands[0].crystal;
    // Non-schema grep skipped; read_file -> readFile; shell.exec/run_command -> exec
    assert.ok(normCrystal.code.steps.every((s) => ['readFile', 'listFiles', 'writeFile', 'exec', 'git'].includes(s.tool)));
    assert.ok(!normCrystal.code.steps.some((s) => s.tool === 'grep'));
    // Unsafe ../outside.txt MUST NOT be emitted into checks[]
    assert.deepEqual(normCrystal.checks, [{ fileExists: 'pyproject.toml' }]);
    // git --no-pager commit MUST be detected as mutating (writes: true, confirm: true)
    assert.equal(normCrystal.writes, true);
    assert.equal(normCrystal.confirm, true);

    // Windows path + .exe mutating exec binary detection
    const exeMutTraces = [
      {
        turnId: 'exe-1',
        prompt: 'Clean build-a and check status',
        calls: [
          { tool: 'bash', args: { command: 'C:\\Tools\\rm.exe -rf build-a' }, ok: true, exitCode: 0 },
          { tool: 'list_files', args: { path: '.' }, ok: true },
        ],
        succeeded: true,
      },
      {
        turnId: 'exe-2',
        prompt: 'Clean build-b and check status',
        calls: [
          { tool: 'bash', args: { command: 'C:\\Tools\\rm.exe -rf build-b' }, ok: true, exitCode: 0 },
          { tool: 'listFiles', args: { path: '.' }, ok: true },
        ],
        succeeded: true,
      },
    ];
    const exeCands = mineCrystalCandidates(exeMutTraces);
    assert.equal(exeCands.length, 1);
    assert.equal(exeCands[0].crystal.code.steps[0].tool, 'exec');
    assert.equal(exeCands[0].crystal.code.steps[1].tool, 'listFiles');
    assert.equal(exeCands[0].crystal.writes, true);
    assert.equal(exeCands[0].crystal.confirm, true);
  });
});
