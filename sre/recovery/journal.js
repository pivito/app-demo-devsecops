'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const {
  describeLease,
  validateOwner
} = require('../lock/lease');

const NAMESPACE = 'sre-lab';
const JOURNAL = 'sre-recovery-journal';
const LEASE = 'sre-experiment-lock';

const EXPECTED_HOST =
  'postgres.sre-lab.svc.cluster.local';

const SCENARIOS = [
  'configuration-error',
  'postgres-unavailable',
  'insufficient-evidence'
];

const TRANSITIONS = {
  PREPARED: ['MUTATION_PENDING'],
  MUTATION_PENDING: [
    'INCIDENT_ACTIVE',
    'RESTORING'
  ],
  INCIDENT_ACTIVE: ['RESTORING'],
  RESTORING: ['RECOVERY_VERIFIED'],
  RECOVERY_VERIFIED: []
};

function ensure(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function idleJournal() {
  return {
    schema_version: '1.0',
    phase: 'IDLE',
    run_id: null,
    owner: null,
    lease_uid: null,
    lease_transition: null,
    scenario: null,
    original_state: null,
    reference_item: null,
    updated_at: null,
    recovery_verified: false
  };
}

function kubectl(args, input) {

  const config =
    process.env.SRE_OPERATOR_KUBECONFIG;

  const connection = config
    ? ['--kubeconfig', config]
    : ['--context', 'kind-devsecops'];

  return JSON.parse(
    execFileSync(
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
    )
  );
}

function validateReference(item) {

  ensure(
    item &&
    Number.isInteger(item.id) &&
    item.id > 0 &&
    item.id <= 2147483647 &&
    typeof item.name === 'string' &&
    item.name.trim().length > 0 &&
    item.name.length <= 120 &&
    Number.isInteger(item.quantity) &&
    item.quantity >= 0 &&
    item.quantity <= 1000000,
    'INVALID_REFERENCE_ITEM'
  );

  return {
    id: item.id,
    name: item.name,
    quantity: item.quantity
  };
}

function validateOriginal(state) {

  ensure(
    state &&
    state.postgres_hostname === EXPECTED_HOST &&
    state.postgres_replicas === 1,
    'INVALID_ORIGINAL_STATE'
  );

  return {
    postgres_hostname: state.postgres_hostname,
    postgres_replicas: state.postgres_replicas
  };
}

function validateJournal(journal) {

  ensure(
    journal &&
    journal.schema_version === '1.0',
    'INVALID_JOURNAL_SCHEMA'
  );

  if (journal.phase === 'IDLE') {

    ensure(
      isDeepStrictEqual(journal, idleJournal()),
      'INVALID_IDLE_JOURNAL'
    );

    return journal;
  }

  ensure(
    Object.hasOwn(TRANSITIONS, journal.phase),
    'INVALID_JOURNAL_PHASE'
  );

  validateOwner(journal.owner);
  validateOwner(journal.run_id);

  ensure(
    typeof journal.lease_uid === 'string' &&
    journal.lease_uid.length > 0 &&
    Number.isInteger(journal.lease_transition) &&
    journal.lease_transition > 0,
    'INVALID_LEASE_BINDING'
  );

  ensure(
    SCENARIOS.includes(journal.scenario),
    'INVALID_SCENARIO'
  );

  validateOriginal(journal.original_state);
  validateReference(journal.reference_item);

  ensure(
    Number.isFinite(Date.parse(journal.updated_at)),
    'INVALID_JOURNAL_TIMESTAMP'
  );

  ensure(
    journal.recovery_verified ===
      (journal.phase === 'RECOVERY_VERIFIED'),
    'INVALID_RECOVERY_STATUS'
  );

  return journal;
}

function readJournal() {

  const resource = kubectl([
    'get', 'configmap', JOURNAL, '-o', 'json'
  ]);

  ensure(
    resource.metadata?.name === JOURNAL &&
    resource.metadata?.namespace === NAMESPACE &&
    resource.metadata?.uid &&
    resource.metadata?.resourceVersion,
    'INVALID_CONFIGMAP_IDENTITY'
  );

  const journal = validateJournal(
    JSON.parse(resource.data['journal.json'])
  );

  return { resource, journal };
}

function activeLease(owner) {

  validateOwner(owner);

  const lease = kubectl([
    'get', 'lease', LEASE, '-o', 'json'
  ]);

  ensure(
    lease.metadata?.name === LEASE &&
    lease.metadata?.namespace === NAMESPACE &&
    lease.metadata?.uid &&
    lease.metadata?.resourceVersion,
    'INVALID_LEASE_IDENTITY'
  );

  const status = describeLease(lease);

  ensure(
    status.state === 'ACQUIRED' &&
    status.holder === owner,
    'ACTIVE_LEASE_REQUIRED'
  );

  ensure(
    Number.isInteger(status.transitions) &&
    status.transitions > 0,
    'INVALID_LEASE_TRANSITION'
  );

  return {
    owner,
    lease_uid: lease.metadata.uid,
    lease_transition: status.transitions
  };
}

function assertBinding(journal, binding) {

  ensure(
    journal.owner === binding.owner &&
    journal.lease_uid === binding.lease_uid &&
    journal.lease_transition ===
      binding.lease_transition,
    'JOURNAL_LEASE_MISMATCH'
  );
}

function prepareJournal(binding, input) {

  validateOwner(input.run_id);

  ensure(
    SCENARIOS.includes(input.scenario),
    'INVALID_SCENARIO'
  );

  return validateJournal({
    schema_version: '1.0',
    phase: 'PREPARED',
    run_id: input.run_id,
    owner: binding.owner,
    lease_uid: binding.lease_uid,
    lease_transition: binding.lease_transition,
    scenario: input.scenario,
    original_state:
      validateOriginal(input.original_state),
    reference_item:
      validateReference(input.reference_item),
    updated_at: new Date().toISOString(),
    recovery_verified: false
  });
}

function validateRecovery(journal, report) {

  ensure(
    report &&
    report.phase === 'recovery' &&
    report.method === 'GET' &&
    report.path ===
      `/api/items/${journal.reference_item.id}` &&
    report.http_status === 200 &&
    report.matches_baseline === true &&
    isDeepStrictEqual(
      report.response,
      journal.reference_item
    ),
    'FUNCTIONAL_RECOVERY_NOT_VERIFIED'
  );

  ensure(
    Number.isFinite(Date.parse(report.timestamp)) &&
    Date.parse(report.timestamp) >=
      Math.floor(
        Date.parse(journal.updated_at) / 1000
      ) * 1000,
    'STALE_RECOVERY_REPORT'
  );
}

function advanceJournal(journal, next, report) {

  validateJournal(journal);

  ensure(
    TRANSITIONS[journal.phase]?.includes(next),
    `INVALID_TRANSITION: ${journal.phase} -> ${next}`
  );

  if (next === 'RECOVERY_VERIFIED') {
    validateRecovery(journal, report);
  }

  return validateJournal({
    ...journal,
    phase: next,
    updated_at: new Date().toISOString(),
    recovery_verified:
      next === 'RECOVERY_VERIFIED'
  });
}

function resetJournal(journal) {

  validateJournal(journal);

  ensure(
    ['PREPARED', 'RECOVERY_VERIFIED']
      .includes(journal.phase),
    'UNSAFE_JOURNAL_RESET'
  );

  return idleJournal();
}

function persist(snapshot, next, binding) {

  validateJournal(next);

  const currentBinding = activeLease(binding.owner);

  assertBinding(binding, currentBinding);

  const resource = snapshot.resource;

  resource.data['journal.json'] =
    JSON.stringify(next, null, 2);

  delete resource.metadata.managedFields;

  const updated = kubectl(
    ['replace', '-f', '-', '-o', 'json'],
    JSON.stringify(resource)
  );

  ensure(
    updated.metadata.uid === resource.metadata.uid &&
    updated.metadata.resourceVersion !==
      resource.metadata.resourceVersion,
    'JOURNAL_UPDATE_NOT_CONFIRMED'
  );

  const saved = validateJournal(
    JSON.parse(updated.data['journal.json'])
  );

  ensure(
    isDeepStrictEqual(saved, next),
    'JOURNAL_CONTENT_MISMATCH'
  );

  return saved;
}

function readJSON(file) {

  ensure(file, 'JSON_FILE_REQUIRED');

  const content = fs.readFileSync(file, 'utf8');

  ensure(
    Buffer.byteLength(content) <= 32768,
    'INPUT_TOO_LARGE'
  );

  return JSON.parse(content);
}

function main() {

  const [action, owner, arg, reportFile] =
    process.argv.slice(2);

  const snapshot = readJournal();

  if (action === 'status') {

    console.log(JSON.stringify({
      uid: snapshot.resource.metadata.uid,
      resource_version:
        snapshot.resource.metadata.resourceVersion,
      journal: snapshot.journal
    }, null, 2));

    return;
  }

  const binding = activeLease(owner);

  let next;

  switch (action) {

    case 'prepare':

      ensure(
        snapshot.journal.phase === 'IDLE',
        'JOURNAL_NOT_IDLE'
      );

      next = prepareJournal(
        binding,
        readJSON(arg)
      );

      break;

    case 'advance':

      assertBinding(snapshot.journal, binding);

      next = advanceJournal(
        snapshot.journal,
        arg,
        reportFile
          ? readJSON(reportFile)
          : undefined
      );

      break;

    case 'reset':

      assertBinding(snapshot.journal, binding);

      next = resetJournal(snapshot.journal);

      break;

    default:

      throw new Error('UNSUPPORTED_JOURNAL_ACTION');
  }

  console.log(JSON.stringify(
    persist(snapshot, next, binding),
    null,
    2
  ));
}

if (require.main === module) {

  try {
    main();
  } catch (error) {
    console.error('JOURNAL_ERROR:', error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  idleJournal,
  validateJournal,
  validateReference,
  validateOriginal,
  assertBinding,
  prepareJournal,
  advanceJournal,
  resetJournal,
  validateRecovery
};
