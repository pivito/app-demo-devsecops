'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { applyGuardrails } = require('./policy');

const {
  validateDiagnosis
} = require('../agent/validate');

const directory =
  process.env.ARTIFACT_DIR || 'sre-artifacts';

function main() {

  const target = path.join(
    directory,
    'guardrail-result.json'
  );

  fs.rmSync(target, { force: true });

  const raw = fs.readFileSync(
    path.join(directory, 'evidence.json'),
    'utf8'
  );

  const input = JSON.parse(raw);

  const original = JSON.parse(
    fs.readFileSync(
      path.join(directory, 'diagnosis.json'),
      'utf8'
    )
  );

  const hash = crypto
    .createHash('sha256')
    .update(raw)
    .digest('hex');

  if (original.evidence_sha256 !== hash) {
    throw new Error('Evidence integrity check failed');
  }

  if (
    original.mode !== 'shadow' ||
    original.schema_version !== '1.0'
  ) {
    throw new Error('Invalid diagnosis envelope');
  }

  const validation = validateDiagnosis(
    original.diagnosis,
    input
  );

  if (!validation.valid) {
    throw new Error('Original diagnosis is invalid');
  }

  const result = applyGuardrails(
    input,
    original.diagnosis
  );

  const output = {
    ...result,
    evaluated_at: new Date().toISOString(),
    model: original.model,
    evidence_sha256: hash
  };

  const temporary = `${target}.${process.pid}.tmp`;

  fs.writeFileSync(
    temporary,
    JSON.stringify(output, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' }
  );

  fs.renameSync(temporary, target);

  console.log(JSON.stringify(output, null, 2));
}

try {
  main();
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
