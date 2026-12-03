'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  applyGuardrails
} = require('../../guardrails/policy');

const {
  validateDiagnosis
} = require('../../agent/validate');

const directory = process.argv[2];

if (!directory) {
  throw new Error('Output directory required');
}

fs.mkdirSync(directory, {
  recursive: true,
  mode: 0o700
});

function write(filename, data) {
  fs.writeFileSync(
    path.join(directory, filename),
    JSON.stringify(data, null, 2) + '\n',
    { mode: 0o600 }
  );
}

const reference = {
  id: 1,
  name: 'synthetic-fixture',
  quantity: 42
};

function report(phase, second, status, response) {
  return {
    phase,
    timestamp: `2026-01-01T10:00:${second}Z`,
    method: 'GET',
    path: '/api/items/1',
    http_status: status,
    matches_baseline: status === 200,
    response
  };
}

write('reference-item.json', reference);

write('baseline.json',
  report('baseline', '00', 200, reference)
);

write('incident.json',
  report('incident', '10', 503, {
    error: 'DATABASE_OPERATION_FAILED',
    dependency: 'postgresql'
  })
);

write('recovery.json',
  report('recovery', '20', 200, reference)
);

function evidenceItem(id, source, data) {
  return {
    id,
    source,
    available: true,
    data
  };
}

const evidence = {
  schema_version: '1.0',
  namespace: 'sre-lab',
  collected_at: '2026-01-01T10:00:15Z',
  evidence: [
    evidenceItem('E01', 'functional_test', {
      method: 'GET',
      operation: 'get_item',
      http_status: 503,
      matches_baseline: false,
      database_error: true
    }),
    evidenceItem('E02', 'application_health', {
      http_status: 200,
      status: 'UP'
    }),
    evidenceItem('E03', 'deployment_configuration', {
      postgres_hostname: 'postgres-invalid.example.test'
    }),
    evidenceItem('E05', 'statefulset_status', {
      desired_replicas: 1,
      current_replicas: 1,
      ready_replicas: 1
    }),
    evidenceItem('E06', 'postgres_endpoints', {
      total_endpoints: 1,
      ready_endpoints: 1
    }),
    evidenceItem('E09', 'application_database_errors', {
      error_count: 1,
      errors: [{
        operation: 'get_item',
        error_code: 'ENOTFOUND'
      }]
    }),
    evidenceItem('E10', 'postgres_service', {
      expected_hostname: 'postgres.example.test',
      ports: [5432]
    })
  ]
};

write('evidence.json', evidence);

const hash = crypto.createHash('sha256')
  .update(
    fs.readFileSync(
      path.join(directory, 'evidence.json')
    )
  )
  .digest('hex');

const diagnosis = {
  category: 'CONFIGURATION_ERROR',
  probable_cause: 'Synthetic hostname mismatch',
  confidence: 'high',
  evidence: [
    {
      source_id: 'E03',
      signal: 'Incorrect configured hostname'
    },
    {
      source_id: 'E09',
      signal: 'ENOTFOUND'
    },
    {
      source_id: 'E10',
      signal: 'Expected hostname differs'
    }
  ],
  next_check: 'Compare configured and expected hostnames',
  execution_authorized: false
};

write('diagnosis.json', {
  schema_version: '1.0',
  mode: 'shadow',
  model: 'synthetic-fixture',
  generated_at: '2026-01-01T10:00:30Z',
  evidence_sha256: hash,
  diagnosis
});

const validation = validateDiagnosis(
  diagnosis,
  evidence
);

if (!validation.valid) {
  throw new Error(JSON.stringify(validation));
}

write('diagnosis-validation.json', validation);

write('guardrail-result.json', {
  ...applyGuardrails(evidence, diagnosis),
  evaluated_at: '2026-01-01T10:00:31Z',
  model: 'synthetic-fixture',
  evidence_sha256: hash
});

write('inference-metrics.json', {
  model: 'synthetic-fixture',
  mode: 'shadow',
  evidence_sha256: hash,
  wall_seconds: 0
});

console.log('Synthetic fixture generated');
