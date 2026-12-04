'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const SCENARIOS = Object.freeze({
  'configuration-error': 'CONFIGURATION_ERROR',
  'postgres-unavailable': 'POSTGRES_UNAVAILABLE',
  'insufficient-evidence': 'INSUFFICIENT_EVIDENCE'
});

const CASE_FILES = Object.freeze([
  'baseline.json',
  'incident.json',
  'recovery.json',
  'reference-item.json',
  'evidence.json',
  'diagnosis.json',
  'diagnosis-validation.json',
  'guardrail-result.json',
  'inference-metrics.json',
  'evaluation.json',
  'experiment-result.json',
  'journal-recovery-verified.json',
  'journal-reset.json',
  'lease-released.json',
  'metadata.json'
]);

function sha256(buffer) {
  return crypto
    .createHash('sha256')
    .update(buffer)
    .digest('hex');
}

function inventory(root, relative = '') {
  const result = [];

  for (const entry of fs.readdirSync(
    path.join(root, relative),
    { withFileTypes: true }
  )) {
    const name = path.posix.join(
      relative,
      entry.name
    );

    assert(
      !entry.isSymbolicLink(),
      `Symbolic link rejected: ${name}`
    );

    if (entry.isDirectory()) {
      result.push(...inventory(root, name));
    } else {
      assert(
        entry.isFile(),
        `Unsupported file: ${name}`
      );

      result.push(name);
    }
  }

  return result.sort();
}

function validateDataset(directory) {
  const root = path.resolve(directory);

  assert(
    fs.lstatSync(root).isDirectory(),
    'Dataset root must be a real directory'
  );

  const actualFiles = inventory(root);

  assert(
    actualFiles.includes('SHA256SUMS'),
    'Missing SHA256SUMS'
  );

  const checksumBytes = fs.readFileSync(
    path.join(root, 'SHA256SUMS')
  );

  const checksums = new Map();

  for (const line of checksumBytes
    .toString('utf8')
    .trim()
    .split('\n')) {

    const match = line.match(
      /^([a-f0-9]{64})  ([a-zA-Z0-9_./-]+)$/
    );

    assert(match, 'Invalid checksum entry');

    const [, hash, name] = match;

    assert(
      name.split('/').every(
        part => part !== '' &&
          part !== '.' &&
          part !== '..'
      ),
      `Unsafe path: ${name}`
    );

    assert(
      name !== 'SHA256SUMS',
      'Self-referencing checksum rejected'
    );

    assert(
      !checksums.has(name),
      `Duplicate checksum: ${name}`
    );

    checksums.set(name, hash);
  }

  assert.deepEqual(
    actualFiles,
    [...checksums.keys(), 'SHA256SUMS'].sort(),
    'Dataset inventory mismatch'
  );

  const verified = new Map();

  for (const [name, expected] of checksums) {
    const bytes = fs.readFileSync(
      path.join(root, name)
    );

    assert.equal(
      sha256(bytes),
      expected,
      `SHA256 mismatch: ${name}`
    );

    verified.set(name, bytes);
  }

  function read(name) {
    assert(
      verified.has(name),
      `Missing verified file: ${name}`
    );

    const value = JSON.parse(
      verified.get(name).toString('utf8')
    );

    assert(
      value &&
      typeof value === 'object' &&
      !Array.isArray(value),
      `Invalid JSON object: ${name}`
    );

    return value;
  }

  const manifest = read('manifest.json');

  assert.equal(manifest.schema_version, '1.0');

  assert.match(
    manifest.dataset_id,
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/
  );

  assert.equal(manifest.source, 'jenkins-archive');

  assert(Array.isArray(manifest.cases));
  assert.equal(manifest.case_count, 3);
  assert.equal(manifest.cases.length, 3);

  const expectedFiles = ['manifest.json'];
  const seenScenarios = new Set();
  const seenRuns = new Set();
  const cases = [];

  for (const entry of manifest.cases) {
    const scenario = entry.scenario;

    assert(
      Object.hasOwn(SCENARIOS, scenario),
      `Unsupported scenario: ${scenario}`
    );

    assert(
      !seenScenarios.has(scenario),
      `Duplicate scenario: ${scenario}`
    );

    seenScenarios.add(scenario);

    assert.match(
      entry.run_id,
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/
    );

    assert(
      !seenRuns.has(entry.run_id),
      'Duplicate run ID'
    );

    seenRuns.add(entry.run_id);

    assert.equal(
      entry.expected_category,
      SCENARIOS[scenario]
    );

    assert(
      Number.isInteger(entry.jenkins_build) &&
      entry.jenkins_build > 0
    );

    assert.equal(
      entry.jenkins_job,
      'app-demo-sre'
    );

    const prefix = `cases/${scenario}/`;

    for (const file of CASE_FILES) {
      expectedFiles.push(prefix + file);
      read(prefix + file);
    }

    const get = name => read(prefix + name);

    assert.deepEqual(
      get('metadata.json'),
      entry,
      'Manifest metadata mismatch'
    );

    const evidence = get('evidence.json');
    const evidenceHash = checksums.get(
      prefix + 'evidence.json'
    );

    assert.equal(
      entry.evidence_sha256,
      evidenceHash
    );

    assert.equal(evidence.schema_version, '1.0');
    assert.equal(evidence.namespace, 'sre-lab');
    assert(Array.isArray(evidence.evidence));

    const expectedCount =
      scenario === 'insufficient-evidence'
        ? 2 : 11;

    assert.equal(
      evidence.evidence.length,
      expectedCount
    );

    const ids = new Set();

    for (const item of evidence.evidence) {
      assert.match(item.id, /^E(0[1-9]|1[01])$/);
      assert(!ids.has(item.id));
      assert.equal(typeof item.available, 'boolean');

      ids.add(item.id);
    }

    assert.deepEqual(
      [...ids].sort(),
      Array.from(
        { length: expectedCount },
        (_, index) =>
          `E${String(index + 1).padStart(2, '0')}`
      )
    );

    const baseline = get('baseline.json');
    const incident = get('incident.json');
    const recovery = get('recovery.json');
    const reference = get('reference-item.json');

    assert.equal(baseline.http_status, 200);
    assert.equal(incident.http_status, 503);
    assert.equal(recovery.http_status, 200);

    for (const report of [
      baseline, incident, recovery
    ]) {
      assert.equal(report.method, 'GET');
      assert.equal(
        report.path,
        `/api/items/${reference.id}`
      );
    }

    assert.equal(baseline.matches_baseline, true);
    assert.equal(recovery.matches_baseline, true);

    assert.deepEqual(baseline.response, reference);
    assert.deepEqual(recovery.response, reference);

    assert.equal(
      incident.response.error,
      'DATABASE_OPERATION_FAILED'
    );

    assert.equal(
      incident.response.dependency,
      'postgresql'
    );

    const times = [
      baseline, incident, recovery
    ].map(report => Date.parse(report.timestamp));

    assert(times.every(Number.isFinite));
    assert(times[0] <= times[1]);
    assert(times[1] <= times[2]);

    const diagnosis = get('diagnosis.json');
    const validation = get('diagnosis-validation.json');
    const guardrail = get('guardrail-result.json');
    const metrics = get('inference-metrics.json');
    const evaluation = get('evaluation.json');
    const experiment = get('experiment-result.json');

    for (const artifact of [
      diagnosis, guardrail, metrics, evaluation
    ]) {
      assert.equal(
        artifact.evidence_sha256,
        evidenceHash
      );
    }

    assert.equal(diagnosis.mode, 'shadow');
    assert.equal(guardrail.mode, 'shadow');

    assert.equal(validation.valid, true);

    assert.equal(
      diagnosis.diagnosis.execution_authorized,
      false
    );

    assert.equal(
      guardrail.execution_authorized,
      false
    );

    assert.equal(
      evaluation.execution_authorized,
      false
    );

    assert.equal(
      diagnosis.diagnosis.category,
      guardrail.original_category
    );

    assert.equal(
      guardrail.effective_category,
      entry.expected_category
    );

    assert.equal(
      evaluation.effective_category,
      entry.expected_category
    );

    assert.equal(
      evaluation.expected_category,
      entry.expected_category
    );

    assert.equal(evaluation.scenario, scenario);
    assert.equal(evaluation.passed, true);
    assert.equal(
      evaluation.guarded_classification_pass,
      true
    );

    assert.equal(experiment.run_id, entry.run_id);
    assert.equal(experiment.scenario, scenario);

    assert.equal(
      experiment.expected_category,
      entry.expected_category
    );

    assert.equal(experiment.recovery, 'passed');
    assert.equal(experiment.exit_code, 0);

    cases.push({
      scenario,
      run_id: entry.run_id,
      jenkins_build: entry.jenkins_build,
      evidence_count: evidence.evidence.length,
      evidence_sha256: evidenceHash,
      expected_category: entry.expected_category,
      historical_raw_category:
        diagnosis.diagnosis.category,
      historical_effective_category:
        guardrail.effective_category,
      historical_guardrail_decision:
        guardrail.decision,
      historical_model: diagnosis.model
    });
  }

  assert.deepEqual(
    [...checksums.keys()].sort(),
    expectedFiles.sort(),
    'Unexpected dataset contract files'
  );

  return {
    schema_version: '1.0',
    dataset_id: manifest.dataset_id,
    dataset_sha256: sha256(checksumBytes),
    verified_files: checksums.size,
    case_count: cases.length,
    cases,
    passed: true
  };
}

module.exports = {
  validateDataset,
  sha256
};

if (require.main === module) {
  try {
    assert.equal(
      process.argv.length,
      3,
      'Usage: node validate.js DATASET_DIRECTORY'
    );

    console.log(JSON.stringify(
      validateDataset(process.argv[2]),
      null,
      2
    ));
  } catch (error) {
    console.error(
      `DATASET_VALIDATION_FAILED: ${error.message}`
    );

    process.exitCode = 1;
  }
}
