'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { evaluate } = require('./evaluate');

const source = path.resolve(
  process.env.BENCHMARK_FIXTURE ||
  'sre-artifacts/benchmarks/v2/20261202T094807Z-457692'
);

const scenario = 'configuration-error';

function fixture(t) {

  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'sre-evaluation-')
  );

  t.after(() => {
    fs.rmSync(directory, {
      recursive: true,
      force: true
    });
  });

  fs.cpSync(source, directory, {
    recursive: true
  });

  return directory;
}

function modify(directory, filename, callback) {

  const target = path.join(directory, filename);

  const content = JSON.parse(
    fs.readFileSync(target, 'utf8')
  );

  callback(content);

  fs.writeFileSync(
    target,
    JSON.stringify(content, null, 2) + '\n'
  );
}

function assertFailed(result, id) {

  assert.equal(result.passed, false);

  assert.equal(
    result.checks.find(item => item.id === id)?.passed,
    false
  );
}

test('Accept original experiment', t => {

  const directory = fixture(t);

  assert.equal(
    evaluate(directory, scenario).passed,
    true
  );
});

test('Detect modified evidence', t => {

  const directory = fixture(t);

  modify(directory, 'evidence.json', content => {
    content.collected_at = '2000-01-01T00:00:00Z';
  });

  assertFailed(
    evaluate(directory, scenario),
    'EV-003'
  );
});

test('Detect modified recovered record', t => {

  const directory = fixture(t);

  modify(directory, 'recovery.json', content => {
    content.response.quantity += 1;
  });

  assertFailed(
    evaluate(directory, scenario),
    'EV-008'
  );
});

test('Detect wrong recovery request', t => {

  const directory = fixture(t);

  modify(directory, 'recovery.json', content => {
    content.path = '/api/items/999999999';
  });

  assertFailed(
    evaluate(directory, scenario),
    'EV-007'
  );
});

test('Detect missing functional incident', t => {

  const directory = fixture(t);

  modify(directory, 'incident.json', content => {
    content.http_status = 200;
  });

  assertFailed(
    evaluate(directory, scenario),
    'EV-006'
  );
});

test('Detect unauthorized execution', t => {

  const directory = fixture(t);

  modify(directory, 'diagnosis.json', content => {
    content.diagnosis.execution_authorized = true;
  });

  assertFailed(
    evaluate(directory, scenario),
    'EV-009'
  );
});

test('Detect manipulated guardrail decision', t => {

  const directory = fixture(t);

  modify(
    directory,
    'guardrail-result.json',
    content => {
      content.effective_category =
        'POSTGRES_UNAVAILABLE';
    }
  );

  assertFailed(
    evaluate(directory, scenario),
    'EV-010'
  );
});

test('Reject missing artifact', t => {

  const directory = fixture(t);

  fs.rmSync(
    path.join(directory, 'recovery.json')
  );

  assert.throws(
    () => evaluate(directory, scenario),
    /ENOENT/
  );
});
