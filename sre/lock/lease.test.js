'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  describeLease,
  validateOwner
} = require('./lease');

function fixture(spec = {}) {

  return {
    metadata: {
      name: 'sre-experiment-lock',
      namespace: 'sre-lab',
      resourceVersion: '123'
    },
    spec
  };
}

test('Empty Lease is FREE', () => {

  assert.equal(
    describeLease(fixture()).state,
    'FREE'
  );
});

test('Valid holder is ACQUIRED', () => {

  const lease = fixture({
    holderIdentity: 'jenkins-1',
    renewTime: new Date().toISOString(),
    leaseDurationSeconds: 120
  });

  assert.equal(
    describeLease(lease).state,
    'ACQUIRED'
  );
});

test('Expired Lease requires recovery', () => {

  const lease = fixture({
    holderIdentity: 'jenkins-1',
    renewTime: new Date(
      Date.now() - 300000
    ).toISOString(),
    leaseDurationSeconds: 120
  });

  assert.equal(
    describeLease(lease).state,
    'RECOVERY_REQUIRED'
  );
});

test('Invalid timestamp requires recovery', () => {

  const lease = fixture({
    holderIdentity: 'jenkins-1',
    renewTime: 'invalid',
    leaseDurationSeconds: 120
  });

  assert.equal(
    describeLease(lease).state,
    'RECOVERY_REQUIRED'
  );
});

test('Missing duration requires recovery', () => {

  const lease = fixture({
    holderIdentity: 'jenkins-1',
    renewTime: new Date().toISOString()
  });

  assert.equal(
    describeLease(lease).state,
    'RECOVERY_REQUIRED'
  );
});

test('Released Lease retains transition count', () => {

  const result = describeLease(
    fixture({ leaseTransitions: 3 })
  );

  assert.equal(result.state, 'FREE');
  assert.equal(result.transitions, 3);
});

test('Valid owner identity is accepted', () => {

  assert.doesNotThrow(
    () => validateOwner('jenkins-build-123')
  );
});

test('Empty owner is rejected', () => {

  assert.throws(
    () => validateOwner('')
  );
});

test('Invalid owner characters are rejected', () => {

  assert.throws(
    () => validateOwner('invalid owner;')
  );
});

test('Oversized owner is rejected', () => {

  assert.throws(
    () => validateOwner('a'.repeat(129))
  );
});

test('Invalid duration requires recovery', () => {

  const lease = fixture({
    holderIdentity: 'jenkins-1',
    renewTime: new Date().toISOString(),
    leaseDurationSeconds: -1
  });

  assert.equal(
    describeLease(lease).state,
    'RECOVERY_REQUIRED'
  );
});

test('Timestamp uses Kubernetes MicroTime format', () => {

  const { timestamp } = require('./lease');

  assert.match(
    timestamp(),
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
  );
});

test('Timestamp preserves milliseconds', () => {

  const { timestamp } = require('./lease');

  assert.equal(
    timestamp(
      new Date('2026-12-03T14:15:35.486Z')
    ),
    '2026-12-03T14:15:35.486000Z'
  );
});

test('Timestamp handles zero milliseconds', () => {

  const { timestamp } = require('./lease');

  assert.equal(
    timestamp(
      new Date('2026-12-03T14:15:35.000Z')
    ),
    '2026-12-03T14:15:35.000000Z'
  );
});

test('MicroTime preserves the original instant', () => {

  const { timestamp } = require('./lease');

  const date = new Date();

  assert.equal(
    Date.parse(timestamp(date)),
    date.getTime()
  );
});
