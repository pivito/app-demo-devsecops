'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { validateDiagnosis } = require('./validate');

const ARTIFACT_DIR =
  process.env.ARTIFACT_DIR || 'sre-artifacts';

const OLLAMA_URL =
  process.env.OLLAMA_URL || 'http://127.0.0.1:11434';

const MODEL =
  process.env.OLLAMA_MODEL || 'qwen2.5:7b';

function writeArtifact(filename, content) {
  const target = path.join(ARTIFACT_DIR, filename);
  const temporary = `${target}.${process.pid}.tmp`;

  fs.writeFileSync(
    temporary,
    JSON.stringify(content, null, 2) + '\n',
    {
      mode: 0o600,
      flag: 'wx'
    }
  );

  fs.renameSync(temporary, target);
}

function sha256(content) {
  return crypto
    .createHash('sha256')
    .update(content)
    .digest('hex');
}

async function main() {

  fs.mkdirSync(ARTIFACT_DIR, {
    recursive: true,
    mode: 0o700
  });

  // Prevent stale results from previous executions.
  for (const filename of [
    'diagnosis.json',
    'diagnosis-validation.json',
    'inference-metrics.json'
  ]) {
    fs.rmSync(
      path.join(ARTIFACT_DIR, filename),
      { force: true }
    );
  }

  const evidenceRaw = fs.readFileSync(
    path.join(ARTIFACT_DIR, 'evidence.json'),
    'utf8'
  );

  if (Buffer.byteLength(evidenceRaw) > 32768) {
    throw new Error('Evidence document too large');
  }

  const input = JSON.parse(evidenceRaw);

  if (
    input.schema_version !== '1.0' ||
    input.namespace !== 'sre-lab' ||
    !Array.isArray(input.evidence) ||
    input.evidence.length < 1 ||
    input.evidence.length > 11
  ) {
    throw new Error('Invalid evidence document');
  }

  const ids = new Set();

  for (const item of input.evidence) {
    if (
      !item ||
      !/^E(0[1-9]|1[01])$/.test(item.id) ||
      typeof item.available !== 'boolean' ||
      ids.has(item.id)
    ) {
      throw new Error('Invalid evidence entry');
    }

    ids.add(item.id);
  }

  const systemPrompt = fs.readFileSync(
    path.join(__dirname, 'prompt.md'),
    'utf8'
  );

  const schema = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'diagnosis.schema.json'),
    'utf8'
  ));

  const request = {
    model: MODEL,
    stream: false,
    keep_alive: '10m',
    format: schema,
    system: systemPrompt,
    prompt:
      'Analiza exclusivamente estas evidencias JSON:\n' +
      JSON.stringify(input),
    options: {
      temperature: 0,
      seed: 42,
      num_ctx: 4096,
      num_predict: 1024
    }
  };

  console.log(`Model: ${MODEL}`);
  console.log(`Evidence count: ${input.evidence.length}`);
  console.log('Mode: SHADOW');
  console.log('Requesting local inference...');

  const started = Date.now();

  const response = await fetch(
    `${OLLAMA_URL}/api/generate`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(300000),
      redirect: 'error'
    }
  );

  if (!response.ok) {
    throw new Error(`Ollama HTTP ${response.status}`);
  }

  const result = await response.json();

  if (
    result.done !== true ||
    typeof result.response !== 'string' ||
    result.done_reason === 'length'
  ) {
    throw new Error('Incomplete model response');
  }

  const metrics = {
    model: result.model || MODEL,
    mode: 'shadow',
    timestamp: new Date().toISOString(),
    wall_seconds: (Date.now() - started) / 1000,
    total_seconds:
      (result.total_duration || 0) / 1e9,
    load_seconds:
      (result.load_duration || 0) / 1e9,
    input_tokens: result.prompt_eval_count || 0,
    output_tokens: result.eval_count || 0,
    tokens_per_second:
      result.eval_duration > 0
        ? result.eval_count / (result.eval_duration / 1e9)
        : null,
    evidence_sha256: sha256(evidenceRaw),
    prompt_sha256: sha256(systemPrompt),
    schema_sha256: sha256(JSON.stringify(schema))
  };

  writeArtifact('inference-metrics.json', metrics);

  let diagnosis;

  try {
    diagnosis = JSON.parse(result.response);
  } catch {
    writeArtifact('diagnosis-validation.json', {
      valid: false,
      errors: ['Model returned invalid JSON']
    });

    throw new Error('Invalid model JSON');
  }

  const validation = validateDiagnosis(diagnosis, input);

  writeArtifact(
    'diagnosis-validation.json',
    validation
  );

  if (!validation.valid) {
    console.error(JSON.stringify(validation, null, 2));
    throw new Error('Diagnosis rejected');
  }

  const output = {
    schema_version: '1.0',
    mode: 'shadow',
    generated_at: new Date().toISOString(),
    model: metrics.model,
    evidence_sha256: metrics.evidence_sha256,
    diagnosis
  };

  writeArtifact('diagnosis.json', output);

  console.log(JSON.stringify(output, null, 2));

  console.log('Diagnosis validation: PASS');
}

main().catch(error => {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
});
