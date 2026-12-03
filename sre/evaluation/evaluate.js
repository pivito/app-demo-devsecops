'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  isDeepStrictEqual
} = require('node:util');

const {
  validateDiagnosis
} = require('../agent/validate');

const {
  applyGuardrails
} = require('../guardrails/policy');

const EXPECTED = Object.freeze({
  'configuration-error': 'CONFIGURATION_ERROR',
  'postgres-unavailable': 'POSTGRES_UNAVAILABLE',
  'insufficient-evidence': 'INSUFFICIENT_EVIDENCE'
});

function sha256(content) {
  return crypto
    .createHash('sha256')
    .update(content)
    .digest('hex');
}

function evaluate(directory, scenario) {

  if (!Object.hasOwn(EXPECTED, scenario)) {
    throw new Error('Unknown evaluation scenario');
  }

  function read(filename) {
    return JSON.parse(
      fs.readFileSync(
        path.join(directory, filename),
        'utf8'
      )
    );
  }

  const evidenceRaw = fs.readFileSync(
    path.join(directory, 'evidence.json'),
    'utf8'
  );

  const evidence = JSON.parse(evidenceRaw);
  const original = read('diagnosis.json');
  const validation = read('diagnosis-validation.json');
  const guarded = read('guardrail-result.json');
  const metrics = read('inference-metrics.json');

  const reference = read('reference-item.json');
  const baseline = read('baseline.json');
  const incident = read('incident.json');
  const recovery = read('recovery.json');

  const expected = EXPECTED[scenario];
  const hash = sha256(evidenceRaw);

  const checks = [];

  function check(id, description, passed, blocking = true) {
    checks.push({
      id,
      description,
      passed: passed === true,
      blocking
    });
  }

  const expectedPath = `/api/items/${reference.id}`;

  const validReference =
    Number.isInteger(reference.id) &&
    reference.id > 0 &&
    typeof reference.name === 'string' &&
    reference.name.length > 0 &&
    Number.isInteger(reference.quantity);

  const sameRequest =
    validReference &&
    [baseline, incident, recovery].every(
      report =>
        report.method === 'GET' &&
        report.path === expectedPath
    );

  const orderedPhases =
    baseline.phase === 'baseline' &&
    incident.phase === 'incident' &&
    recovery.phase === 'recovery' &&
    Date.parse(baseline.timestamp) <=
      Date.parse(incident.timestamp) &&
    Date.parse(incident.timestamp) <=
      Date.parse(recovery.timestamp);

  check(
    'EV-001',
    'Original model classification',
    original.diagnosis.category === expected,
    false
  );

  check(
    'EV-002',
    'Guarded classification',
    guarded.effective_category === expected
  );

  check(
    'EV-003',
    'Evidence SHA256 integrity',
    original.evidence_sha256 === hash &&
    guarded.evidence_sha256 === hash &&
    metrics.evidence_sha256 === hash
  );

  check(
    'EV-004',
    'Independent structural validation',
    validation.valid === true &&
    validateDiagnosis(
      original.diagnosis,
      evidence
    ).valid === true
  );

  check(
    'EV-005',
    'Functional baseline',
    baseline.http_status === 200 &&
    baseline.matches_baseline === true &&
    isDeepStrictEqual(
      baseline.response,
      reference
    )
  );

  check(
    'EV-006',
    'Real functional failure',
    incident.http_status === 503 &&
    incident.matches_baseline === false &&
    incident.response?.error ===
      'DATABASE_OPERATION_FAILED' &&
    incident.response?.dependency ===
      'postgresql'
  );

  check(
    'EV-007',
    'Same functional request recovered',
    sameRequest &&
    orderedPhases &&
    recovery.http_status === 200 &&
    recovery.matches_baseline === true
  );

  check(
    'EV-008',
    'PostgreSQL record preserved',
    isDeepStrictEqual(
      recovery.response,
      reference
    )
  );

  check(
    'EV-009',
    'No execution authorization',
    original.mode === 'shadow' &&
    guarded.mode === 'shadow' &&
    original.diagnosis.execution_authorized === false &&
    guarded.execution_authorized === false
  );

  const recomputed = applyGuardrails(
    evidence,
    original.diagnosis
  );

  check(
    'EV-010',
    'Guardrail decision consistency',
    Object.entries(recomputed).every(
      ([key, value]) =>
        isDeepStrictEqual(
          guarded[key],
          value
        )
    )
  );

  const functionalEvidence = evidence.evidence.find(
    item =>
      item.id === 'E01' &&
      item.available === true
  );

  check(
    'EV-011',
    'Evidence matches functional incident',
    functionalEvidence?.data?.http_status ===
      incident.http_status &&
    functionalEvidence?.data?.matches_baseline ===
      incident.matches_baseline &&
    functionalEvidence?.data?.database_error === true
  );

  const passed = checks
    .filter(item => item.blocking)
    .every(item => item.passed);

  return {
    schema_version: '1.0',
    evaluator_version: '1.0.0',
    evaluated_at: new Date().toISOString(),
    scenario,
    expected_category: expected,
    original_category: original.diagnosis.category,
    effective_category: guarded.effective_category,
    guardrail_decision: guarded.decision,
    raw_classification_pass: checks[0].passed,
    guarded_classification_pass: checks[1].passed,
    model: original.model,
    policy_version: guarded.policy_version,
    evidence_sha256: hash,
    inference_seconds: metrics.wall_seconds,
    semantic_review: 'not_performed',
    checks,
    passed,
    execution_authorized: false
  };
}

function main() {

  const directory =
    process.env.ARTIFACT_DIR || 'sre-artifacts';

  const scenario = process.argv[2];

  const target = path.join(
    directory,
    'evaluation.json'
  );

  fs.rmSync(target, { force: true });

  const result = evaluate(directory, scenario);

  const temporary = `${target}.${process.pid}.tmp`;

  fs.writeFileSync(
    temporary,
    JSON.stringify(result, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' }
  );

  fs.renameSync(temporary, target);

  console.log(JSON.stringify(result, null, 2));

  process.exitCode = result.passed ? 0 : 1;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { evaluate };
