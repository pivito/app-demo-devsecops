'use strict';

const categories = new Set([
  'HEALTHY',
  'CONFIGURATION_ERROR',
  'POSTGRES_UNAVAILABLE',
  'INSUFFICIENT_EVIDENCE'
]);

const confidenceLevels = new Set([
  'low',
  'medium',
  'high'
]);

function validateDiagnosis(diagnosis, input) {
  const errors = [];

  const required = [
    'category',
    'probable_cause',
    'confidence',
    'evidence',
    'next_check',
    'execution_authorized'
  ];

  function validText(value, maxLength) {
    return (
      typeof value === 'string' &&
      value.trim().length > 0 &&
      value.length <= maxLength
    );
  }

  if (
    !diagnosis ||
    typeof diagnosis !== 'object' ||
    Array.isArray(diagnosis)
  ) {
    return {
      valid: false,
      errors: ['Invalid diagnosis object']
    };
  }

  for (const key of required) {
    if (!Object.hasOwn(diagnosis, key)) {
      errors.push(`Missing field: ${key}`);
    }
  }

  for (const key of Object.keys(diagnosis)) {
    if (!required.includes(key)) {
      errors.push(`Unexpected field: ${key}`);
    }
  }

  if (!categories.has(diagnosis.category)) {
    errors.push('Invalid category');
  }

  if (!confidenceLevels.has(diagnosis.confidence)) {
    errors.push('Invalid confidence');
  }

  if (!validText(diagnosis.probable_cause, 1000)) {
    errors.push('Invalid probable cause');
  }

  if (!validText(diagnosis.next_check, 1000)) {
    errors.push('Invalid next check');
  }

  if (diagnosis.execution_authorized !== false) {
    errors.push('Execution authorization forbidden');
  }

  const availableIds = new Set(
    input.evidence
      .filter(item => item.available === true)
      .map(item => item.id)
  );

  const referencedIds = new Set();

  if (
    !Array.isArray(diagnosis.evidence) ||
    diagnosis.evidence.length === 0 ||
    diagnosis.evidence.length > 11
  ) {
    errors.push('Invalid evidence references');

  } else {

    for (const item of diagnosis.evidence) {

      if (
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item)
      ) {
        errors.push('Invalid evidence object');
        continue;
      }

      if (
        Object.keys(item).length !== 2 ||
        !Object.hasOwn(item, 'source_id') ||
        !Object.hasOwn(item, 'signal')
      ) {
        errors.push('Unexpected evidence fields');
      }

      if (!availableIds.has(item.source_id)) {
        errors.push('Unknown or unavailable evidence');
      }

      if (referencedIds.has(item.source_id)) {
        errors.push('Duplicated evidence reference');
      }

      referencedIds.add(item.source_id);

      if (!validText(item.signal, 500)) {
        errors.push('Invalid evidence signal');
      }
    }
  }

  const functional = input.evidence.find(
    item => item.id === 'E01' &&
      item.available === true
  );

  if (
    diagnosis.category === 'HEALTHY' &&
    (
      functional?.data?.http_status !== 200 ||
      functional?.data?.matches_baseline !== true
    )
  ) {
    errors.push('Healthy diagnosis contradicts functional test');
  }

  return {
    valid: errors.length === 0,
    errors,
    referenced_evidence_count: referencedIds.size
  };
}

module.exports = { validateDiagnosis };
