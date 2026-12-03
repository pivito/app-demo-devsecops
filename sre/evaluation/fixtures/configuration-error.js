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

function createFixture(directory) {

  function write(filename, content) {

    const raw = JSON.stringify(content, null, 2) + '\n';

    fs.writeFileSync(
      path.join(directory, filename),
      raw
    );

    return raw;
  }

  const reference = {
    id: 1,
    name: 'synthetic-test-item',
    quantity: 42
  };

  const request = {
    method: 'GET',
    path: '/api/items/1'
  };

  const baseline = {
    phase: 'baseline',
    timestamp: '2026-01-01T10:00:00Z',
    ...request,
    http_status: 200,
    matches_baseline: true,
    response: reference
  };

  const incident = {
    phase: 'incident',
    timestamp: '2026-01-01T10:00:10Z',
    ...request,
    http_status: 503,
    matches_baseline: false,
    response: {
      error: 'DATABASE_OPERATION_FAILED',
      dependency: 'postgresql'
    }
  };

  const recovery = {
    phase: 'recovery',
    timestamp: '2026-01-01T10:00:20Z',
    ...request,
    http_status: 200,
    matches_baseline: true,
    response: reference
  };

  const evidence = {
    schema_version: '1.0',
    namespace: 'sre-lab',
    collected_at: '2026-01-01T10:00:11Z',
    evidence: [
      {
        id: 'E01',
        source: 'synthetic functional test',
        available: true,
        data: {
          method: 'GET',
          operation: 'get_item',
          http_status: 503,
          matches_baseline: false,
          database_error: true
        }
      },
      {
        id: 'E03',
        source: 'synthetic deployment configuration',
        available: true,
        data: {
          postgres_hostname:
            'postgres-invalid.sre-lab.svc.cluster.local'
        }
      },
      {
        id: 'E05',
        source: 'synthetic PostgreSQL state',
        available: true,
        data: {
          desired_replicas: 1,
          current_replicas: 1,
          ready_replicas: 1
        }
      },
      {
        id: 'E06',
        source: 'synthetic PostgreSQL endpoints',
        available: true,
        data: {
          total_endpoints: 1,
          ready_endpoints: 1
        }
      },
      {
        id: 'E09',
        source: 'synthetic application logs',
        available: true,
        data: {
          errors: [
            {
              operation: 'get_item',
              error_code: 'ENOTFOUND'
            }
          ]
        }
      },
      {
        id: 'E10',
        source: 'synthetic expected configuration',
        available: true,
        data: {
          expected_hostname:
            'postgres.sre-lab.svc.cluster.local'
        }
      }
    ]
  };

  const diagnosis = {
    category: 'CONFIGURATION_ERROR',
    probable_cause:
      'Incorrect PostgreSQL hostname in application configuration.',
    confidence: 'high',
    evidence: [
      {
        source_id: 'E01',
        signal: 'Functional request returns HTTP 503.'
      },
      {
        source_id: 'E03',
        signal: 'Incorrect PostgreSQL hostname.'
      },
      {
        source_id: 'E09',
        signal: 'DNS resolution error ENOTFOUND.'
      }
    ],
    next_check:
      'Compare configured hostname with expected service DNS.',
    execution_authorized: false
  };

  const validation = validateDiagnosis(
    diagnosis,
    evidence
  );

  if (validation.valid !== true) {
    throw new Error(
      'Invalid synthetic diagnosis: ' +
      JSON.stringify(validation)
    );
  }

  const guarded = applyGuardrails(
    evidence,
    diagnosis
  );

  if (
    guarded.effective_category !==
    'CONFIGURATION_ERROR'
  ) {
    throw new Error(
      'Synthetic evidence does not satisfy policy: ' +
      JSON.stringify(guarded)
    );
  }

  const raw = write('evidence.json', evidence);

  const hash = crypto
    .createHash('sha256')
    .update(raw)
    .digest('hex');

  write('reference-item.json', reference);
  write('baseline.json', baseline);
  write('incident.json', incident);
  write('recovery.json', recovery);

  write('diagnosis.json', {
    mode: 'shadow',
    model: 'synthetic-test-model',
    evidence_sha256: hash,
    diagnosis
  });

  write('diagnosis-validation.json', validation);

  write('guardrail-result.json', {
    ...guarded,
    mode: 'shadow',
    evidence_sha256: hash
  });

  write('inference-metrics.json', {
    evidence_sha256: hash,
    wall_seconds: 0
  });
}

module.exports = { createFixture };
