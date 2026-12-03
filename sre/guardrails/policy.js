'use strict';

const POLICY_VERSION = '1.0.0';

function assessEvidence(input) {

  const entries = new Map(
    input.evidence
      .filter(item => item.available === true)
      .map(item => [item.id, item.data])
  );

  const functional = entries.get('E01');
  const configuration = entries.get('E03');
  const statefulset = entries.get('E05');
  const endpoints = entries.get('E06');
  const pods = entries.get('E08');
  const errors = entries.get('E09');
  const service = entries.get('E10');

  const healthy =
    functional?.http_status === 200 &&
    functional?.matches_baseline === true;

  const failed =
    functional?.http_status === 503 &&
    functional?.database_error === true;

  const actualHost =
    configuration?.postgres_hostname;

  const expectedHost =
    service?.expected_hostname;

  const knownHosts =
    typeof actualHost === 'string' &&
    actualHost.length > 0 &&
    typeof expectedHost === 'string' &&
    expectedHost.length > 0;

  const hostnameMismatch =
    knownHosts && actualHost !== expectedHost;

  const hostnameCorrect =
    knownHosts && actualHost === expectedHost;

  const dnsError =
    Array.isArray(errors?.errors) &&
    errors.errors.some(error =>
      error.operation === 'get_item' &&
      error.error_code === 'ENOTFOUND'
    );

  const postgresReady =
    statefulset?.ready_replicas > 0 &&
    endpoints?.ready_endpoints > 0;

  const postgresUnavailable =
    statefulset?.ready_replicas === 0 &&
    endpoints?.ready_endpoints === 0 &&
    pods?.count === 0;

  const candidates = [];

  if (healthy) {
    candidates.push('HEALTHY');
  }

  if (
    failed &&
    hostnameMismatch &&
    dnsError &&
    postgresReady
  ) {
    candidates.push('CONFIGURATION_ERROR');
  }

  if (
    failed &&
    hostnameCorrect &&
    postgresUnavailable
  ) {
    candidates.push('POSTGRES_UNAVAILABLE');
  }

  return {
    policy_version: POLICY_VERSION,
    available_evidence: [...entries.keys()],
    supported_categories: candidates,
    observations: {
      functional_healthy: healthy,
      functional_failed: failed,
      hostname_mismatch: hostnameMismatch,
      hostname_correct: hostnameCorrect,
      dns_error: dnsError,
      postgres_ready: postgresReady,
      postgres_unavailable: postgresUnavailable
    }
  };
}

function applyGuardrails(input, diagnosis) {

  const assessment = assessEvidence(input);

  const original = diagnosis.category;

  const candidates =
    assessment.supported_categories;

  const authorized =
    diagnosis.execution_authorized !== false;

  const available = new Set(
    assessment.available_evidence
  );

  const validReferences =
    Array.isArray(diagnosis.evidence) &&
    diagnosis.evidence.length > 0 &&
    diagnosis.evidence.every(item =>
      available.has(item.source_id)
    );

  const accepted =
    !authorized &&
    validReferences &&
    (
      (
        original === 'INSUFFICIENT_EVIDENCE' &&
        candidates.length !== 1
      ) ||
      (
        candidates.length === 1 &&
        candidates[0] === original
      )
    );

  const reasons = [];

  if (authorized) {
    reasons.push('EXECUTION_AUTHORIZATION_REJECTED');
  }

  if (!validReferences) {
    reasons.push('INVALID_EVIDENCE_REFERENCES');
  }

  if (!accepted && candidates.length === 0) {
    reasons.push('INSUFFICIENT_CAUSAL_EVIDENCE');
  }

  if (candidates.length > 1) {
    reasons.push('AMBIGUOUS_EVIDENCE');
  }

  if (
    candidates.length === 1 &&
    candidates[0] !== original
  ) {
    reasons.push('DIAGNOSIS_NOT_SUPPORTED');
  }

  return {
    schema_version: '1.0',
    mode: 'shadow',
    policy_version: POLICY_VERSION,
    original_category: original,
    effective_category: accepted
      ? original
      : 'INSUFFICIENT_EVIDENCE',
    decision: accepted
      ? 'ACCEPT'
      : 'ABSTAIN',
    original_accepted: accepted,
    reasons,
    next_check: accepted
      ? 'Revisar el diagnostico original.'
      : 'Recopilar o revisar evidencias adicionales de solo lectura.',
    execution_authorized: false,
    assessment
  };
}

module.exports = {
  assessEvidence,
  applyGuardrails
};
