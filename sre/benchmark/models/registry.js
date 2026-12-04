'use strict';

const assert = require('node:assert/strict');

const OLLAMA_URL = 'http://127.0.0.1:11434';

async function request(endpoint) {
  const response = await fetch(
    `${OLLAMA_URL}${endpoint}`,
    {
      signal: AbortSignal.timeout(10000),
      redirect: 'error'
    }
  );

  if (!response.ok) {
    throw new Error(
      `Ollama HTTP ${response.status}: ${endpoint}`
    );
  }

  return response.json();
}

async function listModels() {
  const [version, registry] = await Promise.all([
    request('/api/version'),
    request('/api/tags')
  ]);

  assert.equal(typeof version.version, 'string');
  assert(Array.isArray(registry.models));

  return {
    schema_version: '1.0',
    runtime: 'ollama',
    runtime_version: version.version,
    endpoint: OLLAMA_URL,
    discovered_at: new Date().toISOString(),
    models: registry.models.map(model => ({
      name: model.name,
      digest: model.digest,
      size_bytes: model.size,
      format: model.details?.format ?? null,
      family: model.details?.family ?? null,
      parameter_size:
        model.details?.parameter_size ?? null,
      quantization:
        model.details?.quantization_level ?? null,
      context_length:
        model.details?.context_length ?? null
    }))
  };
}

async function resolveModel(name) {
  assert.equal(typeof name, 'string');

  assert.match(
    name,
    /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/
  );

  const registry = await listModels();

  const matches = registry.models.filter(
    model => model.name === name
  );

  assert.equal(
    matches.length,
    1,
    `Model missing or ambiguous: ${name}`
  );

  const model = matches[0];

  assert.match(
    model.digest,
    /^[a-f0-9]{64}$/,
    'Invalid model digest'
  );

  assert(
    Number.isSafeInteger(model.size_bytes) &&
    model.size_bytes > 0
  );

  return {
    runtime: registry.runtime,
    runtime_version: registry.runtime_version,
    endpoint: registry.endpoint,
    discovered_at: registry.discovered_at,
    ...model
  };
}

module.exports = {
  OLLAMA_URL,
  listModels,
  resolveModel
};

if (require.main === module) {
  const name = process.argv[2];

  const operation = name
    ? resolveModel(name)
    : listModels();

  operation
    .then(result => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch(error => {
      console.error(`MODEL_REGISTRY_ERROR: ${error.message}`);
      process.exitCode = 1;
    });
}
