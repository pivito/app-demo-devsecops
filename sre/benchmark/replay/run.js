'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  spawnSync,
  execFileSync
} = require('node:child_process');

const {
  validateDataset,
  sha256
} = require('../dataset/validate');

const {
  resolveModel,
  OLLAMA_URL
} = require('../models/registry');

const {
  evaluate
} = require('../../evaluation/evaluate');

const ROOT = path.resolve(__dirname, '../../..');

const DATASETS = path.join(
  ROOT, 'sre-artifacts', 'datasets'
);

const REPLAYS = path.join(
  ROOT, 'sre-artifacts', 'replays'
);

const INPUT_FILES = [
  'evidence.json',
  'baseline.json',
  'incident.json',
  'recovery.json',
  'reference-item.json'
];

const CODE_FILES = [
  'sre/agent/diagnose.js',
  'sre/agent/validate.js',
  'sre/agent/prompt.md',
  'sre/agent/diagnosis.schema.json',
  'sre/guardrails/evaluate.js',
  'sre/guardrails/policy.js',
  'sre/evaluation/evaluate.js',
  'sre/benchmark/dataset/validate.js',
  'sre/benchmark/models/registry.js',
  'sre/benchmark/replay/run.js'
];

function readJSON(directory, filename) {
  return JSON.parse(
    fs.readFileSync(
      path.join(directory, filename),
      'utf8'
    )
  );
}

function writeJSON(directory, filename, value) {
  const target = path.join(directory, filename);
  const temporary = `${target}.${process.pid}.tmp`;

  fs.writeFileSync(
    temporary,
    JSON.stringify(value, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' }
  );

  fs.renameSync(temporary, target);
}

function hashFile(filename) {
  return sha256(fs.readFileSync(filename));
}

function safeId(value) {
  assert.equal(typeof value, 'string');

  assert.match(
    value,
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/
  );

  return value;
}

function codeFingerprint() {
  return Object.fromEntries(
    CODE_FILES.map(filename => [
      filename,
      hashFile(path.join(ROOT, filename))
    ])
  );
}

function git(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10000
  }).trim();
}

function runStage(script, directory, model, stage) {
  const env = {
    PATH: path.dirname(process.execPath) + ':/usr/bin:/bin',
    LANG: 'C.UTF-8',
    ARTIFACT_DIR: directory,
    OLLAMA_URL,
    OLLAMA_MODEL: model
  };

  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, script)],
    {
      cwd: directory,
      env,
      encoding: 'utf8',
      timeout: 330000,
      maxBuffer: 4 * 1024 * 1024,
      killSignal: 'SIGKILL'
    }
  );

  fs.writeFileSync(
    path.join(directory, `${stage}.log`),
    [
      result.stdout || '',
      result.stderr || '',
      result.error?.message || ''
    ].join('\n'),
    { mode: 0o600, flag: 'wx' }
  );

  if (result.error || result.status !== 0) {
    throw new Error(
      `${stage} failed: ${
        result.error?.message ||
        result.signal ||
        result.status
      }`
    );
  }
}

function verifyInputs(directory, hashes) {
  for (const [filename, expected] of
    Object.entries(hashes)) {

    assert.equal(
      hashFile(path.join(directory, filename)),
      expected,
      `Input integrity failure: ${filename}`
    );
  }
}

function writeChecksums(directory) {
  const lines = fs.readdirSync(directory)
    .filter(name => name !== 'SHA256SUMS')
    .sort()
    .map(name => {
      const file = path.join(directory, name);

      assert(fs.lstatSync(file).isFile());

      return `${hashFile(file)}  ${name}`;
    });

  fs.writeFileSync(
    path.join(directory, 'SHA256SUMS'),
    lines.join('\n') + '\n',
    { mode: 0o600, flag: 'wx' }
  );
}

function createReplayEngine(overrides = {}) {
  const runtime = Object.freeze({
    datasets: DATASETS,
    replays: REPLAYS,
    validateDataset,
    resolveModel,
    codeFingerprint,
    git,
    runStage,
    evaluate,
    ...overrides
  });

  return async function runReplay(
    datasetId, scenario, modelName
  ) {
  safeId(datasetId);
  safeId(scenario);

  const datasetDirectory = path.join(
    runtime.datasets, datasetId
  );

  const dataset = runtime.validateDataset(datasetDirectory);

  assert.equal(dataset.dataset_id, datasetId);

  const selected = dataset.cases.find(
    item => item.scenario === scenario
  );

  assert(selected, `Unknown scenario: ${scenario}`);

  const model = await runtime.resolveModel(modelName);

  const codeHashes = runtime.codeFingerprint();

  const source = path.join(
    datasetDirectory, 'cases', scenario
  );

  const manifest = fs.readFileSync(
    path.join(datasetDirectory, 'SHA256SUMS'),
    'utf8'
  );

  assert.equal(
    sha256(manifest),
    dataset.dataset_sha256
  );

  const checksums = new Map(
    manifest.trim().split('\n').map(line => [
      line.slice(66),
      line.slice(0, 64)
    ])
  );

  const inputBytes = new Map();
  const inputHashes = {};

  for (const filename of INPUT_FILES) {
    const bytes = fs.readFileSync(
      path.join(source, filename)
    );

    const hash = sha256(bytes);

    assert.equal(
      hash,
      checksums.get(`cases/${scenario}/${filename}`),
      `Source integrity failure: ${filename}`
    );

    inputBytes.set(filename, bytes);
    inputHashes[filename] = hash;
  }

  assert.equal(
    inputHashes['evidence.json'],
    selected.evidence_sha256
  );

  const runId =
    new Date().toISOString()
      .replace(/[-:.]/g, '') +
    '-' + crypto.randomUUID();

  fs.mkdirSync(runtime.replays, {
    recursive: true,
    mode: 0o700
  });

  const directory = path.join(runtime.replays, runId);

  fs.mkdirSync(directory, {
    mode: 0o700
  });

  const started = Date.now();

  let stage = 'prepare';

  const metadata = {
    schema_version: '1.0',
    execution_type: 'evidence-replay',
    run_id: runId,
    dataset_id: datasetId,
    dataset_sha256: dataset.dataset_sha256,
    source_run_id: selected.run_id,
    source_jenkins_build: selected.jenkins_build,
    scenario,
    model,
    git_commit: runtime.git(['rev-parse', 'HEAD']),
    git_dirty: runtime.git(['status', '--porcelain']) !== '',
    node_version: process.version,
    code_sha256: codeHashes,
    input_sha256: inputHashes,
    inference_options: {
      temperature: 0,
      seed: 42,
      num_ctx: 4096,
      num_predict: 1024,
      keep_alive: '10m'
    },
    started_at: new Date(started).toISOString()
  };

  try {
    // Only the original evidence is present
    // during the model inference stage.

    fs.writeFileSync(
      path.join(directory, 'evidence.json'),
      inputBytes.get('evidence.json'),
      { mode: 0o600, flag: 'wx' }
    );

    assert.deepEqual(
      fs.readdirSync(directory),
      ['evidence.json']
    );

    stage = 'inference';

    await runtime.runStage(
      'sre/agent/diagnose.js',
      directory,
      modelName,
      stage
    );

    verifyInputs(directory, {
      'evidence.json': selected.evidence_sha256
    });

    const diagnosis = readJSON(
      directory, 'diagnosis.json'
    );

    const metrics = readJSON(
      directory, 'inference-metrics.json'
    );

    assert.equal(diagnosis.model, modelName);
    assert.equal(metrics.model, modelName);

    assert.equal(
      diagnosis.diagnosis.execution_authorized,
      false
    );

    stage = 'guardrails';

    await runtime.runStage(
      'sre/guardrails/evaluate.js',
      directory,
      modelName,
      stage
    );

    stage = 'evaluation';

    // Historical functional reports become
    // available only after inference.

    for (const filename of INPUT_FILES) {
      if (filename === 'evidence.json') {
        continue;
      }

      fs.writeFileSync(
        path.join(directory, filename),
        inputBytes.get(filename),
        { mode: 0o600, flag: 'wx' }
      );
    }

    verifyInputs(directory, inputHashes);

    const evaluation = runtime.evaluate(directory, scenario);

    writeJSON(
      directory,
      'evaluation.json',
      evaluation
    );

    assert.equal(
      evaluation.expected_category,
      selected.expected_category
    );

    const integrityChecks = evaluation.checks.filter(
      check => !['EV-001', 'EV-002'].includes(check.id)
    );

    assert(
      integrityChecks.every(check => check.passed),
      'Evaluation integrity checks failed'
    );

    stage = 'provenance';

    const modelAfter = await runtime.resolveModel(modelName);

    assert.equal(
      modelAfter.digest,
      model.digest,
      'Model digest changed during replay'
    );

    assert.equal(
      modelAfter.runtime_version,
      model.runtime_version,
      'Ollama version changed during replay'
    );

    assert.deepEqual(
      runtime.codeFingerprint(),
      codeHashes,
      'Benchmark code changed during replay'
    );

    assert.equal(
      runtime.validateDataset(datasetDirectory).dataset_sha256,
      dataset.dataset_sha256,
      'Original dataset changed during replay'
    );

    verifyInputs(directory, inputHashes);

    const result = {
      ...metadata,
      status: 'COMPLETED',
      expected_category: evaluation.expected_category,
      raw_category: evaluation.original_category,
      guarded_category: evaluation.effective_category,
      raw_classification_pass:
        evaluation.raw_classification_pass,
      guarded_classification_pass:
        evaluation.guarded_classification_pass,
      guardrail_decision: evaluation.guardrail_decision,
      quality_gate_passed: evaluation.passed,
      semantic_review: evaluation.semantic_review,
      execution_authorized: false,
      inference_seconds: metrics.wall_seconds,
      model_load_seconds: metrics.load_seconds,
      tokens_per_second: metrics.tokens_per_second,
      total_wall_seconds: (Date.now() - started) / 1000,
      completed_at: new Date().toISOString()
    };

    writeJSON(directory, 'replay-result.json', result);

    writeChecksums(directory);

    return result;

  } catch (error) {
    const failure = {
      ...metadata,
      status: 'FAILED',
      failed_stage: stage,
      error: error.message,
      execution_permitted_by_replay: false,
      completed_at: new Date().toISOString()
    };

    writeJSON(directory, 'replay-result.json', failure);

    throw new Error(
      `Replay ${runId}: ${stage}: ${error.message}`
    );
  }
}

}

const runReplay = createReplayEngine();

module.exports = {
  runReplay,
  createReplayEngine
};

if (require.main === module) {
  if (process.argv.length !== 5) {
    console.error(
      'Usage: node run.js DATASET SCENARIO MODEL'
    );

    process.exitCode = 2;

  } else {
    runReplay(...process.argv.slice(2))
      .then(result => {
        console.log(JSON.stringify(result, null, 2));
      })
      .catch(error => {
        console.error(`REPLAY_ERROR: ${error.message}`);
        process.exitCode = 1;
      });
  }
}
