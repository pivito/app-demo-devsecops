'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createReplayEngine } = require('./run');
const { sha256 } = require('../dataset/validate');

const DATASET = 'synthetic-replay-v1';
const SCENARIO = 'configuration-error';
const MODEL = 'synthetic-model:7b';
const CATEGORY = 'CONFIGURATION_ERROR';

function read(directory, filename) {
  return JSON.parse(
    fs.readFileSync(
      path.join(directory, filename),
      'utf8'
    )
  );
}

function write(directory, filename, value) {
  fs.writeFileSync(
    path.join(directory, filename),
    JSON.stringify(value, null, 2) + '\n'
  );
}

function hash(filename) {
  return sha256(fs.readFileSync(filename));
}

function snapshot(directory) {
  const result = {};

  function walk(current, prefix = '') {
    for (const entry of fs.readdirSync(
      current, { withFileTypes: true }
    )) {
      const relative = path.posix.join(
        prefix, entry.name
      );

      const filename = path.join(
        current, entry.name
      );

      if (entry.isDirectory()) {
        walk(filename, relative);
      } else {
        result[relative] = hash(filename);
      }
    }
  }

  walk(directory);

  return result;
}

function setup(t, options = {}) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'sre-replay-test-')
  );

  t.after(() => {
    fs.rmSync(root, {
      recursive: true,
      force: true
    });
  });

  const datasets = path.join(root, 'datasets');
  const replays = path.join(root, 'replays');

  const datasetDirectory = path.join(
    datasets, DATASET
  );

  const source = path.join(
    datasetDirectory, 'cases', SCENARIO
  );

  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(replays);

  const reference = {
    id: 1,
    name: 'synthetic-replay-item',
    quantity: 42
  };

  write(source, 'reference-item.json', reference);

  for (const [phase, status] of [
    ['baseline', 200],
    ['incident', 503],
    ['recovery', 200]
  ]) {
    write(source, `${phase}.json`, {
      phase,
      method: 'GET',
      path: '/api/items/1',
      http_status: status,
      matches_baseline: status === 200,
      response: status === 200
        ? reference
        : {
            error: 'DATABASE_OPERATION_FAILED',
            dependency: 'postgresql'
          }
    });
  }

  write(source, 'evidence.json', {
    schema_version: '1.0',
    namespace: 'sre-lab',
    evidence: [{
      id: 'E01',
      available: true,
      data: {
        http_status: 503,
        database_error: true
      }
    }]
  });

  const evidenceHash = hash(
    path.join(source, 'evidence.json')
  );

  const checksums = Object.entries(
    snapshot(datasetDirectory)
  ).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, digest]) => `${digest}  ${name}`)
    .join('\n') + '\n';

  fs.writeFileSync(
    path.join(datasetDirectory, 'SHA256SUMS'),
    checksums
  );

  const datasetHash = sha256(checksums);

  const dataset = {
    passed: true,
    dataset_id: DATASET,
    dataset_sha256: datasetHash,
    cases: [{
      scenario: SCENARIO,
      expected_category: CATEGORY,
      evidence_sha256: evidenceHash,
      run_id: 'synthetic-source-run',
      jenkins_build: 1
    }]
  };

  const model = {
    name: MODEL,
    digest: 'a'.repeat(64),
    runtime: 'ollama',
    runtime_version: 'synthetic-runtime',
    size_bytes: 1000
  };

  const calls = {
    inference: 0,
    guardrails: 0,
    resolve: 0,
    fingerprint: 0,
    evaluation: 0,
    dataset: 0
  };

  const runtime = {
    datasets,
    replays,

    validateDataset(directory) {
      calls.dataset++;

      assert.equal(
        directory,
        datasetDirectory,
        'Unknown dataset'
      );

      return dataset;
    },

    async resolveModel(name) {
      calls.resolve++;

      assert.equal(name, MODEL, 'Unknown model');

      if (
        options.changeDigest &&
        calls.resolve > 1
      ) {
        return {
          ...model,
          digest: 'b'.repeat(64)
        };
      }

      return { ...model };
    },

    codeFingerprint() {
      calls.fingerprint++;

      return {
        'synthetic-code.js':
          options.changeCode &&
          calls.fingerprint > 1
            ? 'b'.repeat(64)
            : 'a'.repeat(64)
      };
    },

    git(args) {
      return args[0] === 'rev-parse'
        ? 'a'.repeat(40)
        : '';
    },

    async runStage(script, directory, name, stage) {
      assert.equal(name, MODEL);

      if (stage === 'inference') {
        calls.inference++;

        assert.equal(
          script,
          'sre/agent/diagnose.js'
        );

        assert.deepEqual(
          fs.readdirSync(directory),
          ['evidence.json']
        );

        if (options.inspectInference) {
          options.inspectInference(directory);
        }

        if (options.failInference) {
          throw new Error(
            'Synthetic inference failure'
          );
        }

        write(directory, 'diagnosis.json', {
          model: MODEL,
          evidence_sha256: evidenceHash,
          diagnosis: {
            category: options.wrongCategory
              ? 'POSTGRES_UNAVAILABLE'
              : CATEGORY,
            execution_authorized:
              options.authorize === true
          }
        });

        write(directory, 'inference-metrics.json', {
          model: MODEL,
          evidence_sha256: evidenceHash,
          wall_seconds: 0.1,
          load_seconds: 0,
          tokens_per_second: 50
        });

        write(directory, 'diagnosis-validation.json', {
          valid: true
        });

      } else if (stage === 'guardrails') {
        calls.guardrails++;

        assert.equal(
          script,
          'sre/guardrails/evaluate.js'
        );

        assert.equal(
          fs.existsSync(
            path.join(directory, 'baseline.json')
          ),
          false
        );

        write(directory, 'guardrail-result.json', {
          execution_authorized: false,
          evidence_sha256: evidenceHash,
          effective_category: options.wrongCategory
            ? 'INSUFFICIENT_EVIDENCE'
            : CATEGORY
        });

      } else {
        throw new Error(`Unknown stage: ${stage}`);
      }

      fs.writeFileSync(
        path.join(directory, `${stage}.log`),
        `Synthetic ${stage}\n`
      );
    },

    evaluate(directory, scenario) {
      calls.evaluation++;

      assert.equal(scenario, SCENARIO);

      for (const filename of [
        'baseline.json',
        'incident.json',
        'recovery.json',
        'reference-item.json'
      ]) {
        assert.equal(
          hash(path.join(directory, filename)),
          hash(path.join(source, filename))
        );
      }

      const correct = !options.wrongCategory;

      return {
        expected_category: CATEGORY,
        original_category: correct
          ? CATEGORY
          : 'POSTGRES_UNAVAILABLE',
        effective_category: correct
          ? CATEGORY
          : 'INSUFFICIENT_EVIDENCE',
        raw_classification_pass: correct,
        guarded_classification_pass: correct,
        guardrail_decision: correct
          ? 'ACCEPT'
          : 'ABSTAIN',
        semantic_review: 'not_performed',
        execution_authorized: false,
        passed: correct,
        checks: Array.from(
          { length: 11 },
          (_, index) => ({
            id: `EV-${String(index + 1).padStart(3, '0')}`,
            passed: index < 2 ? correct : true
          })
        )
      };
    }
  };

  const run = createReplayEngine(runtime);

  return {
    run,
    source,
    replays,
    datasetDirectory,
    datasetHash,
    calls,
    execute: () => run(DATASET, SCENARIO, MODEL)
  };
}

function failedResult(context) {
  const directories = fs.readdirSync(
    context.replays
  );

  assert.equal(directories.length, 1);

  const result = read(
    path.join(context.replays, directories[0]),
    'replay-result.json'
  );

  assert.equal(result.status, 'FAILED');
  assert.equal(
    result.execution_permitted_by_replay,
    false
  );

  return result;
}

test('RP-001 - Complete valid replay', async t => {
  const context = setup(t);
  const result = await context.execute();

  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.quality_gate_passed, true);
  assert.equal(result.execution_authorized, false);
  assert.equal(result.dataset_sha256, context.datasetHash);
  assert.equal(context.calls.inference, 1);
  assert.equal(context.calls.guardrails, 1);
  assert.equal(context.calls.evaluation, 1);
});

test('RP-002 - Reject unknown dataset', async t => {
  const context = setup(t);

  await assert.rejects(
    context.run('unknown-dataset', SCENARIO, MODEL),
    /Unknown dataset/
  );

  assert.equal(context.calls.inference, 0);
});

test('RP-003 - Reject unknown scenario', async t => {
  const context = setup(t);

  await assert.rejects(
    context.run(DATASET, 'unknown-scenario', MODEL),
    /Unknown scenario/
  );

  assert.equal(context.calls.inference, 0);
});

test('RP-004 - Reject path traversal', async t => {
  const context = setup(t);

  await assert.rejects(
    context.run('../outside', SCENARIO, MODEL),
    { code: 'ERR_ASSERTION' }
  );

  await assert.rejects(
    context.run(DATASET, '../outside', MODEL),
    { code: 'ERR_ASSERTION' }
  );

  assert.equal(context.calls.dataset, 0);
});

test('RP-005 - Reject unknown model', async t => {
  const context = setup(t);

  await assert.rejects(
    context.run(DATASET, SCENARIO, 'unknown:7b'),
    /Unknown model/
  );

  assert.equal(context.calls.inference, 0);
});

test('RP-006 - Reject modified source evidence', async t => {
  const context = setup(t);

  fs.appendFileSync(
    path.join(context.source, 'evidence.json'),
    '\n'
  );

  await assert.rejects(
    context.execute(),
    /Source integrity failure: evidence.json/
  );

  assert.equal(context.calls.inference, 0);
});

test('RP-007 - Ground truth absent during inference', async t => {
  let inspected = false;

  const context = setup(t, {
    inspectInference(directory) {
      inspected = true;

      assert.deepEqual(
        fs.readdirSync(directory),
        ['evidence.json']
      );

      const evidence = read(directory, 'evidence.json');

      assert.equal(
        Object.hasOwn(evidence, 'expected_category'),
        false
      );
    }
  });

  await context.execute();

  assert.equal(inspected, true);
});

test('RP-008 - Preserve original dataset', async t => {
  const context = setup(t);

  const before = snapshot(
    context.datasetDirectory
  );

  await context.execute();

  assert.deepEqual(
    snapshot(context.datasetDirectory),
    before
  );
});

test('RP-009 - Generate unique replay IDs', async t => {
  const context = setup(t);

  const first = await context.execute();
  const second = await context.execute();

  assert.notEqual(first.run_id, second.run_id);
  assert.equal(
    fs.readdirSync(context.replays).length,
    2
  );
});

test('RP-010 - Reject execution authorization', async t => {
  const context = setup(t, {
    authorize: true
  });

  await assert.rejects(
    context.execute(),
    /inference/
  );

  assert.equal(context.calls.guardrails, 0);
  assert.equal(
    failedResult(context).failed_stage,
    'inference'
  );
});

test('RP-011 - Wrong classification is not a technical failure', async t => {
  const context = setup(t, {
    wrongCategory: true
  });

  const result = await context.execute();

  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.raw_classification_pass, false);
  assert.equal(result.guarded_classification_pass, false);
  assert.equal(result.quality_gate_passed, false);
});

test('RP-012 - Preserve inference failure', async t => {
  const context = setup(t, {
    failInference: true
  });

  await assert.rejects(
    context.execute(),
    /Synthetic inference failure/
  );

  const result = failedResult(context);

  assert.equal(result.failed_stage, 'inference');
  assert.equal(context.calls.evaluation, 0);
});

test('RP-013 - Detect model digest change', async t => {
  const context = setup(t, {
    changeDigest: true
  });

  await assert.rejects(
    context.execute(),
    /Model digest changed/
  );

  assert.equal(
    failedResult(context).failed_stage,
    'provenance'
  );
});

test('RP-014 - Detect code fingerprint change', async t => {
  const context = setup(t, {
    changeCode: true
  });

  await assert.rejects(
    context.execute(),
    /Benchmark code changed/
  );

  assert.equal(
    failedResult(context).failed_stage,
    'provenance'
  );
});

test('RP-015 - Verify generated artifact checksums', async t => {
  const context = setup(t);
  const result = await context.execute();

  const directory = path.join(
    context.replays, result.run_id
  );

  const checksums = fs.readFileSync(
    path.join(directory, 'SHA256SUMS'),
    'utf8'
  ).trim().split('\n');

  const files = fs.readdirSync(directory)
    .filter(name => name !== 'SHA256SUMS')
    .sort();

  assert.equal(checksums.length, 13);

  assert.deepEqual(
    checksums.map(line => line.slice(66)).sort(),
    files
  );

  for (const line of checksums) {
    const expected = line.slice(0, 64);
    const filename = line.slice(66);

    assert.equal(
      hash(path.join(directory, filename)),
      expected
    );
  }
});

test('RP-016 - Preserve previous replay artifacts', async t => {
  const context = setup(t);

  const first = await context.execute();

  const directory = path.join(
    context.replays, first.run_id
  );

  const before = snapshot(directory);

  await context.execute();

  assert.deepEqual(
    snapshot(directory),
    before
  );
});
