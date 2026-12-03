'use strict';

const { execFileSync } = require('node:child_process');

const NAMESPACE = 'sre-lab';
const LEASE_NAME = 'sre-experiment-lock';
const DURATION = 120;

function kubectl(args, input) {

  const config = process.env.SRE_OPERATOR_KUBECONFIG;

  const connection = config
    ? ['--kubeconfig', config]
    : ['--context', 'kind-devsecops'];

  return execFileSync(
    'kubectl',
    [
      ...connection,
      '--namespace', NAMESPACE,
      '--request-timeout=10s',
      ...args
    ],
    {
      encoding: 'utf8',
      input,
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe']
    }
  );
}

function readLease() {

  const lease = JSON.parse(
    kubectl([
      'get',
      'lease',
      LEASE_NAME,
      '-o', 'json'
    ])
  );

  if (
    lease.metadata?.name !== LEASE_NAME ||
    lease.metadata?.namespace !== NAMESPACE ||
    !lease.metadata?.resourceVersion ||
    !lease.metadata?.uid
  ) {
    throw new Error('Invalid Lease identity');
  }

  return lease;
}

function replaceLease(lease) {

  return JSON.parse(
    kubectl(
      ['replace', '-f', '-', '-o', 'json'],
      JSON.stringify(lease)
    )
  );
}

function validateOwner(owner) {

  if (
    typeof owner !== 'string' ||
    !/^[a-zA-Z0-9._:-]{1,128}$/.test(owner)
  ) {
    throw new Error('Invalid owner identity');
  }
}

function timestamp(date = new Date()) {
  return date.toISOString().replace(
    /\.(\d{3})Z$/,
    '.$1000Z'
  );
}

function describeLease(lease) {

  const spec = lease.spec || {};
  const holder = spec.holderIdentity || null;

  const renewed = Date.parse(
    spec.renewTime || spec.acquireTime || ''
  );

  const duration = spec.leaseDurationSeconds;

  const validTime =
    Number.isFinite(renewed) &&
    Number.isInteger(duration) &&
    duration > 0;

  const expired = holder
    ? !validTime ||
      Date.now() >= renewed + duration * 1000
    : false;

  return {
    name: LEASE_NAME,
    namespace: NAMESPACE,
    resource_version: lease.metadata.resourceVersion,
    holder,
    state: !holder
      ? 'FREE'
      : expired
        ? 'RECOVERY_REQUIRED'
        : 'ACQUIRED',
    acquire_time: spec.acquireTime || null,
    renew_time: spec.renewTime || null,
    duration_seconds: duration || null,
    transitions: spec.leaseTransitions || 0
  };
}

function acquire(owner) {

  validateOwner(owner);

  const lease = readLease();
  const status = describeLease(lease);

  if (status.holder) {
    throw new Error(
      `LOCK_BUSY: ${status.state}; holder=${status.holder}`
    );
  }

  const now = timestamp();

  lease.spec = {
    holderIdentity: owner,
    leaseDurationSeconds: DURATION,
    acquireTime: now,
    renewTime: now,
    leaseTransitions: status.transitions + 1
  };

  return describeLease(replaceLease(lease));
}

function assertOwner(owner) {

  validateOwner(owner);

  const lease = readLease();
  const status = describeLease(lease);

  if (status.holder !== owner) {
    throw new Error('LOCK_OWNERSHIP_LOST');
  }

  if (status.state !== 'ACQUIRED') {
    throw new Error('LOCK_EXPIRED_RECOVERY_REQUIRED');
  }

  return lease;
}

function renew(owner) {

  const lease = assertOwner(owner);

  lease.spec.renewTime = timestamp();

  return describeLease(replaceLease(lease));
}

function release(owner) {

  const lease = assertOwner(owner);

  lease.spec = {
    leaseTransitions:
      lease.spec.leaseTransitions || 0
  };

  return describeLease(replaceLease(lease));
}

function status() {

  return describeLease(readLease());
}

function main() {

  const [action, owner] = process.argv.slice(2);

  let result;

  switch (action) {

    case 'status':
      result = status();
      break;

    case 'acquire':
      result = acquire(owner);
      break;

    case 'renew':
      result = renew(owner);
      break;

    case 'assert-owner':
      result = describeLease(assertOwner(owner));
      break;

    case 'release':
      result = release(owner);
      break;

    default:
      throw new Error('Unsupported lock action');
  }

  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {

  try {
    main();
  } catch (error) {

    console.error(
      'LOCK_ERROR:',
      error.message
    );

    process.exitCode = 1;
  }
}

module.exports = {
  describeLease,
  validateOwner,
  timestamp
};
