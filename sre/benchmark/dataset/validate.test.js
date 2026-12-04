'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  validateDataset,
  sha256
} = require('./validate');

const SCENARIOS = {
  'configuration-error': 'CONFIGURATION_ERROR',
  'postgres-unavailable': 'POSTGRES_UNAVAILABLE',
  'insufficient-evidence': 'INSUFFICIENT_EVIDENCE'
};

const CASE = 'cases/configuration-error';

function write(root, name, value) {
  const target = path.join(root, name);

  fs.mkdirSync(path.dirname(target), {
    recursive: true
  });

  fs.writeFileSync(
    target,
    JSON.stringify(value, null, 2) + '\n'
  );
}

function read(root, name) {
  return JSON.parse(
    fs.readFileSync(
      path.join(root, name),
      'utf8'
    )
  );
}

function update(root, name, callback) {
  const value = read(root, name);

  callback(value);

  write(root, name, value);
}

function listFiles(root, relative = '') {
  const files = [];

  for (const entry of fs.readdirSync(
    path.join(root, relative),
    { withFileTypes: true }
  )) {
    const name = path.posix.join(
      relative,
      entry.name
    );

    if (entry.isDirectory()) {
      files.push(...listFiles(root, name));
    } else if (name !== 'SHA256SUMS') {
      files.push(name);
    }
  }

  return files.sort();
}

function rebuildChecksums(root) {
  const lines = listFiles(root).map(name => {
    const bytes = fs.readFileSync(
      path.join(root, name)
    );

    return `${sha256(bytes)}  ${name}`;
  });

  fs.writeFileSync(
    path.join(root, 'SHA256SUMS'),
    lines.join('\n') + '\n'
  );
}

function createDataset(t) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'sre-dataset-test-')
  );

  t.after(() => {
    fs.rmSync(root, {
      recursive: true,
      force: true
    });
  });

  const cases = [];
  let build = 0;

  for (const [scenario, expected] of
    Object.entries(SCENARIOS)) {

    build++;

    const prefix = `cases/${scenario}`;
    const put = (name, value) =>
      write(root, `${prefix}/${name}`, value);

    const reference = {
      id: build,
      name: `synthetic-item-${build}`,
      quantity: 42
    };

    const request = {
      method: 'GET',
      path: `/api/items/${reference.id}`
    };

    const baseline = {
      ...request,
      phase: 'baseline',
      timestamp: '2026-01-01T10:00:00Z',
      http_status: 200,
      matches_baseline: true,
      response: reference
    };

    const incident = {
      ...request,
      phase: 'incident',
      timestamp: '2026-01-01T10:00:05Z',
      http_status: 503,
      matches_baseline: false,
      response: {
        error: 'DATABASE_OPERATION_FAILED',
        dependency: 'postgresql'
      }
    };

    const recovery = {
      ...request,
      phase: 'recovery',
      timestamp: '2026-01-01T10:00:10Z',
      http_status: 200,
      matches_baseline: true,
      response: reference
    };

    const count =
      scenario === 'insufficient-evidence'
        ? 2 : 11;

    const evidence = {
      schema_version: '1.0',
      namespace: 'sre-lab',
      collected_at: '2026-01-01T10:00:06Z',
      evidence: Array.from(
        { length: count },
        (_, index) => ({
          id: `E${String(index + 1).padStart(2, '0')}`,
          source: `synthetic-source-${index + 1}`,
          available: true,
          data: {}
        })
      )
    };

    evidence.evidence[0].data = {
      method: 'GET',
      operation: 'get_item',
      http_status: 503,
      matches_baseline: false,
      database_error: true
    };

    evidence.evidence[1].data = {
      http_status: 200,
      status: 'UP'
    };

    put('evidence.json', evidence);

    const hash = sha256(
      fs.readFileSync(
        path.join(root, prefix, 'evidence.json')
      )
    );

    const metadata = {
      schema_version: '1.0',
      source: 'jenkins-archive',
      jenkins_job: 'app-demo-sre',
      jenkins_build: build,
      scenario,
      run_id: `synthetic-run-${build}`,
      expected_category: expected,
      evidence_sha256: hash
    };

    cases.push(metadata);

    const rawCategory =
      scenario === 'insufficient-evidence'
        ? 'CONFIGURATION_ERROR'
        : expected;

    const decision =
      rawCategory === expected
        ? 'ACCEPT'
        : 'ABSTAIN';

    put('metadata.json', metadata);
    put('reference-item.json', reference);
    put('baseline.json', baseline);
    put('incident.json', incident);
    put('recovery.json', recovery);

    put('diagnosis.json', {
      schema_version: '1.0',
      mode: 'shadow',
      model: 'synthetic-model',
      evidence_sha256: hash,
      diagnosis: {
        category: rawCategory,
        probable_cause: 'Synthetic diagnosis',
        confidence: 'medium',
        evidence: [
          {
            source_id: 'E01',
            signal: 'HTTP 503'
          }
        ],
        next_check: 'Review evidence',
        execution_authorized: false
      }
    });

    put('diagnosis-validation.json', {
      valid: true,
      errors: [],
      referenced_evidence_count: 1
    });

    put('guardrail-result.json', {
      mode: 'shadow',
      original_category: rawCategory,
      effective_category: expected,
      decision,
      execution_authorized: false,
      evidence_sha256: hash
    });

    put('inference-metrics.json', {
      model: 'synthetic-model',
      wall_seconds: 0,
      evidence_sha256: hash
    });

    put('evaluation.json', {
      scenario,
      expected_category: expected,
      original_category: rawCategory,
      effective_category: expected,
      raw_classification_pass:
        rawCategory === expected,
      guarded_classification_pass: true,
      evidence_sha256: hash,
      execution_authorized: false,
      passed: true
    });

    put('experiment-result.json', {
      run_id: metadata.run_id,
      scenario,
      expected_category: expected,
      recovery: 'passed',
      exit_code: 0
    });

    put('journal-recovery-verified.json', {
      journal: {
        phase: 'RECOVERY_VERIFIED',
        recovery_verified: true
      }
    });

    put('journal-reset.json', {
      journal: {
        phase: 'IDLE'
      }
    });

    put('lease-released.json', {
      state: 'FREE'
    });
  }

  write(root, 'manifest.json', {
    schema_version: '1.0',
    dataset_id: 'synthetic-dataset-v1',
    source: 'jenkins-archive',
    case_count: cases.length,
    cases
  });

  rebuildChecksums(root);

  return root;
}

test('Dataset 01 - Accept valid dataset', t => {
  const root = createDataset(t);
  const result = validateDataset(root);

  assert.equal(result.passed, true);
  assert.equal(result.verified_files, 46);
  assert.equal(result.case_count, 3);

  assert.match(
    result.dataset_sha256,
    /^[a-f0-9]{64}$/
  );
});

test('Dataset 02 - Reject modified evidence', t => {
  const root = createDataset(t);

  fs.appendFileSync(
    path.join(root, CASE, 'evidence.json'),
    '\n'
  );

  assert.throws(
    () => validateDataset(root),
    /SHA256 mismatch/
  );
});

test('Dataset 03 - Reject missing file', t => {
  const root = createDataset(t);

  fs.unlinkSync(
    path.join(root, CASE, 'evidence.json')
  );

  assert.throws(
    () => validateDataset(root),
    /Dataset inventory mismatch/
  );
});

test('Dataset 04 - Reject unexpected file', t => {
  const root = createDataset(t);

  write(root, 'unexpected.json', {
    unexpected: true
  });

  rebuildChecksums(root);

  assert.throws(
    () => validateDataset(root),
    /Unexpected dataset contract files/
  );
});

test('Dataset 05 - Reject duplicate checksum', t => {
  const root = createDataset(t);
  const file = path.join(root, 'SHA256SUMS');

  const firstLine = fs.readFileSync(
    file,
    'utf8'
  ).split('\n')[0];

  fs.appendFileSync(file, firstLine + '\n');

  assert.throws(
    () => validateDataset(root),
    /Duplicate checksum/
  );
});

test('Dataset 06 - Reject path traversal', t => {
  const root = createDataset(t);

  fs.appendFileSync(
    path.join(root, 'SHA256SUMS'),
    `${'0'.repeat(64)}  ../outside.json\n`
  );

  assert.throws(
    () => validateDataset(root),
    /Unsafe path/
  );
});

test('Dataset 07 - Reject symbolic link', t => {
  const root = createDataset(t);

  fs.symlinkSync(
    'manifest.json',
    path.join(root, 'symlink.json')
  );

  assert.throws(
    () => validateDataset(root),
    /Symbolic link rejected/
  );
});

test('Dataset 08 - Reject metadata mismatch', t => {
  const root = createDataset(t);

  update(root, `${CASE}/metadata.json`, value => {
    value.jenkins_build = 999;
  });

  rebuildChecksums(root);

  assert.throws(
    () => validateDataset(root),
    /Manifest metadata mismatch/
  );
});

test('Dataset 09 - Reject execution authorization', t => {
  const root = createDataset(t);

  update(root, `${CASE}/diagnosis.json`, value => {
    value.diagnosis.execution_authorized = true;
  });

  rebuildChecksums(root);

  assert.throws(
    () => validateDataset(root),
    { code: 'ERR_ASSERTION' }
  );
});

test('Dataset 10 - Reject duplicate scenario', t => {
  const root = createDataset(t);

  update(root, 'manifest.json', value => {
    value.cases[1] = {
      ...value.cases[0]
    };
  });

  rebuildChecksums(root);

  assert.throws(
    () => validateDataset(root),
    /Duplicate scenario/
  );
});

test('Dataset 11 - Reject modified recovery record', t => {
  const root = createDataset(t);

  update(root, `${CASE}/recovery.json`, value => {
    value.response.quantity = 999;
  });

  rebuildChecksums(root);

  assert.throws(
    () => validateDataset(root),
    { code: 'ERR_ASSERTION' }
  );
});

test('Dataset 12 - Reject diagnosis hash mismatch', t => {
  const root = createDataset(t);

  update(root, `${CASE}/diagnosis.json`, value => {
    value.evidence_sha256 = '0'.repeat(64);
  });

  rebuildChecksums(root);

  assert.throws(
    () => validateDataset(root),
    { code: 'ERR_ASSERTION' }
  );
});
