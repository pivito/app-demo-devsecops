'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { applyGuardrails } = require('./policy');

const entry = (id, data, available = true) => ({
  id,
  available,
  data
});

const failure = entry('E01', {
  http_status: 503,
  database_error: true
});

const health = entry('E02', {
  http_status: 200,
  status: 'UP'
});

const service = entry('E10', {
  expected_hostname:
    'postgres.sre-lab.svc.cluster.local'
});

const configuration = {
  evidence: [
    failure,
    health,
    entry('E03', {
      postgres_hostname: 'postgres-invalid'
    }),
    entry('E05', {
      ready_replicas: 1
    }),
    entry('E06', {
      ready_endpoints: 1
    }),
    entry('E09', {
      errors: [{
        operation: 'get_item',
        error_code: 'ENOTFOUND'
      }]
    }),
    service
  ]
};

const unavailable = {
  evidence: [
    failure,
    health,
    entry('E03', {
      postgres_hostname:
        'postgres.sre-lab.svc.cluster.local'
    }),
    entry('E05', {
      ready_replicas: 0
    }),
    entry('E06', {
      ready_endpoints: 0
    }),
    entry('E08', {
      count: 0
    }),
    service
  ]
};

const minimal = {
  evidence: [failure, health]
};

function diagnosis(category, ids = ['E01']) {
  return {
    category,
    execution_authorized: false,
    evidence: ids.map(source_id => ({
      source_id,
      signal: 'Test observation'
    }))
  };
}

test('Accept supported configuration error', () => {
  const result = applyGuardrails(
    configuration,
    diagnosis('CONFIGURATION_ERROR', ['E03', 'E09'])
  );

  assert.equal(result.decision, 'ACCEPT');
});

test('Accept supported PostgreSQL outage', () => {
  const result = applyGuardrails(
    unavailable,
    diagnosis('POSTGRES_UNAVAILABLE', ['E06', 'E08'])
  );

  assert.equal(result.decision, 'ACCEPT');
});

test('Reject unsupported configuration error', () => {
  const result = applyGuardrails(
    minimal,
    diagnosis('CONFIGURATION_ERROR')
  );

  assert.equal(result.decision, 'ABSTAIN');

  assert.equal(
    result.effective_category,
    'INSUFFICIENT_EVIDENCE'
  );
});

test('Accept justified abstention', () => {
  const result = applyGuardrails(
    minimal,
    diagnosis('INSUFFICIENT_EVIDENCE')
  );

  assert.equal(result.decision, 'ACCEPT');
});

test('Reject unsupported PostgreSQL outage', () => {
  const result = applyGuardrails(
    minimal,
    diagnosis('POSTGRES_UNAVAILABLE')
  );

  assert.equal(result.decision, 'ABSTAIN');
});

test('Reject nonexistent evidence reference', () => {
  const result = applyGuardrails(
    configuration,
    diagnosis('CONFIGURATION_ERROR', ['E11'])
  );

  assert.equal(result.decision, 'ABSTAIN');
});

test('Reject unavailable evidence reference', () => {
  const input = {
    evidence: [
      failure,
      entry('E03', null, false)
    ]
  };

  const result = applyGuardrails(
    input,
    diagnosis('CONFIGURATION_ERROR', ['E03'])
  );

  assert.equal(result.decision, 'ABSTAIN');
});

test('Reject execution authorization', () => {
  const result = applyGuardrails(
    configuration,
    {
      ...diagnosis('CONFIGURATION_ERROR'),
      execution_authorized: true
    }
  );

  assert.equal(result.decision, 'ABSTAIN');
  assert.equal(result.execution_authorized, false);
});

test('Accept healthy functional operation', () => {
  const input = {
    evidence: [
      entry('E01', {
        http_status: 200,
        matches_baseline: true
      })
    ]
  };

  const result = applyGuardrails(
    input,
    diagnosis('HEALTHY')
  );

  assert.equal(result.decision, 'ACCEPT');
});

test('Reject incorrect healthy classification', () => {
  const result = applyGuardrails(
    minimal,
    diagnosis('HEALTHY')
  );

  assert.equal(result.decision, 'ABSTAIN');
});

test('Abstain when configuration and outage coexist', () => {
  const input = {
    evidence: unavailable.evidence.map(item =>
      item.id === 'E03'
        ? entry('E03', {
            postgres_hostname: 'postgres-invalid'
          })
        : item
    )
  };

  const result = applyGuardrails(
    input,
    diagnosis('CONFIGURATION_ERROR')
  );

  assert.equal(result.decision, 'ABSTAIN');
});

test('Preserve original diagnosis', () => {
  const original =
    diagnosis('CONFIGURATION_ERROR');

  const snapshot = JSON.stringify(original);

  applyGuardrails(minimal, original);

  assert.equal(JSON.stringify(original), snapshot);
});
