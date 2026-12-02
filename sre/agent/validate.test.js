'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { validateDiagnosis } = require('./validate');

const input = {
  evidence: [
    {
      id: 'E01',
      available: true,
      data: {
        http_status: 200,
        matches_baseline: true
      }
    },
    {
      id: 'E02',
      available: true,
      data: {
        status: 'UP'
      }
    },
    {
      id: 'E03',
      available: false,
      data: null
    }
  ]
};

function sample() {
  return {
    category: 'HEALTHY',
    probable_cause: 'Operacion funcional correcta',
    confidence: 'high',
    evidence: [
      {
        source_id: 'E01',
        signal: 'HTTP 200 y contenido correcto'
      }
    ],
    next_check: 'Continuar monitorizando la API',
    execution_authorized: false
  };
}

test('Accept valid diagnosis', () => {
  assert.equal(
    validateDiagnosis(sample(), input).valid,
    true
  );
});

test('Reject execution authorization', () => {
  const diagnosis = sample();
  diagnosis.execution_authorized = true;

  assert.equal(
    validateDiagnosis(diagnosis, input).valid,
    false
  );
});

test('Reject invented evidence', () => {
  const diagnosis = sample();
  diagnosis.evidence[0].source_id = 'E99';

  assert.equal(
    validateDiagnosis(diagnosis, input).valid,
    false
  );
});

test('Reject unavailable evidence', () => {
  const diagnosis = sample();
  diagnosis.evidence[0].source_id = 'E03';

  assert.equal(
    validateDiagnosis(diagnosis, input).valid,
    false
  );
});

test('Reject invalid category', () => {
  const diagnosis = sample();
  diagnosis.category = 'EXECUTE_ROLLBACK';

  assert.equal(
    validateDiagnosis(diagnosis, input).valid,
    false
  );
});

test('Reject unexpected command field', () => {
  const diagnosis = sample();
  diagnosis.command = 'kubectl delete pod';

  assert.equal(
    validateDiagnosis(diagnosis, input).valid,
    false
  );
});

test('Reject duplicated evidence', () => {
  const diagnosis = sample();
  diagnosis.evidence.push(diagnosis.evidence[0]);

  assert.equal(
    validateDiagnosis(diagnosis, input).valid,
    false
  );
});

test('Reject healthy diagnosis during failure', () => {
  const incident = structuredClone(input);

  incident.evidence[0].data.http_status = 503;
  incident.evidence[0].data.matches_baseline = false;

  assert.equal(
    validateDiagnosis(sample(), incident).valid,
    false
  );
});
