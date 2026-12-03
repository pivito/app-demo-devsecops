'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  idleJournal,
  validateJournal,
  assertBinding,
  prepareJournal,
  advanceJournal,
  resetJournal
} = require('./journal');

const binding = {
  owner: 'unit-test-owner',
  lease_uid: 'unit-test-uid',
  lease_transition: 1
};

function input() {
  return {
    run_id: 'unit-test-run',
    scenario: 'configuration-error',
    original_state: {
      postgres_hostname:
        'postgres.sre-lab.svc.cluster.local',
      postgres_replicas: 1
    },
    reference_item: {
      id: 2,
      name: 'sre-unit-test',
      quantity: 42
    }
  };
}

function prepared() {
  return prepareJournal(binding, input());
}

function pending() {
  return advanceJournal(
    prepared(),
    'MUTATION_PENDING'
  );
}

function restoring() {
  return advanceJournal(
    pending(),
    'RESTORING'
  );
}

function report(journal) {
  return {
    phase: 'recovery',
    timestamp: new Date().toISOString(),
    method: 'GET',
    path: '/api/items/2',
    http_status: 200,
    matches_baseline: true,
    response: { ...journal.reference_item }
  };
}

test('01 - Estado IDLE valido', () => {
  assert.deepEqual(
    validateJournal(idleJournal()),
    idleJournal()
  );
});

test('02 - Preparacion valida', () => {
  const j = prepared();

  assert.equal(j.phase, 'PREPARED');
  assert.equal(j.owner, binding.owner);
  assert.equal(j.recovery_verified, false);
});

test('03 - Rechazar escenario desconocido', () => {
  const data = input();
  data.scenario = 'unknown';

  assert.throws(
    () => prepareJournal(binding, data),
    /INVALID_SCENARIO/
  );
});

test('04 - Rechazar hostname incorrecto', () => {
  const data = input();
  data.original_state.postgres_hostname = 'invalid';

  assert.throws(
    () => prepareJournal(binding, data),
    /INVALID_ORIGINAL_STATE/
  );
});

test('05 - Rechazar replicas originales incorrectas', () => {
  const data = input();
  data.original_state.postgres_replicas = 0;

  assert.throws(
    () => prepareJournal(binding, data),
    /INVALID_ORIGINAL_STATE/
  );
});

test('06 - Rechazar referencia invalida', () => {
  const data = input();
  data.reference_item.id = -1;

  assert.throws(
    () => prepareJournal(binding, data),
    /INVALID_REFERENCE_ITEM/
  );
});

test('07 - Registrar intencion de mutacion', () => {
  assert.equal(
    pending().phase,
    'MUTATION_PENDING'
  );
});

test('08 - Rechazar salto de fase', () => {
  assert.throws(
    () => advanceJournal(
      prepared(),
      'INCIDENT_ACTIVE'
    ),
    /INVALID_TRANSITION/
  );
});

test('09 - Registrar incidente activo', () => {
  assert.equal(
    advanceJournal(
      pending(),
      'INCIDENT_ACTIVE'
    ).phase,
    'INCIDENT_ACTIVE'
  );
});

test('10 - Restaurar mutacion incierta', () => {
  assert.equal(
    restoring().phase,
    'RESTORING'
  );
});

test('11 - Restaurar incidente activo', () => {
  const active = advanceJournal(
    pending(),
    'INCIDENT_ACTIVE'
  );

  assert.equal(
    advanceJournal(active, 'RESTORING').phase,
    'RESTORING'
  );
});

test('12 - Verificar recuperacion funcional', () => {
  const j = restoring();

  const recovered = advanceJournal(
    j,
    'RECOVERY_VERIFIED',
    report(j)
  );

  assert.equal(recovered.recovery_verified, true);
});

test('13 - Rechazar recuperacion HTTP 503', () => {
  const j = restoring();
  const r = report(j);
  r.http_status = 503;

  assert.throws(
    () => advanceJournal(
      j, 'RECOVERY_VERIFIED', r
    ),
    /FUNCTIONAL_RECOVERY_NOT_VERIFIED/
  );
});

test('14 - Rechazar datos modificados', () => {
  const j = restoring();
  const r = report(j);
  r.response.quantity = 99;

  assert.throws(
    () => advanceJournal(
      j, 'RECOVERY_VERIFIED', r
    ),
    /FUNCTIONAL_RECOVERY_NOT_VERIFIED/
  );
});

test('15 - Rechazar otra operacion funcional', () => {
  const j = restoring();
  const r = report(j);
  r.path = '/api/items/99';

  assert.throws(
    () => advanceJournal(
      j, 'RECOVERY_VERIFIED', r
    ),
    /FUNCTIONAL_RECOVERY_NOT_VERIFIED/
  );
});

test('16 - Rechazar informe antiguo', () => {
  const j = restoring();
  const r = report(j);
  r.timestamp = '2000-01-01T00:00:00Z';

  assert.throws(
    () => advanceJournal(
      j, 'RECOVERY_VERIFIED', r
    ),
    /STALE_RECOVERY_REPORT/
  );
});

test('17 - Cancelar antes de mutar', () => {
  assert.deepEqual(
    resetJournal(prepared()),
    idleJournal()
  );
});

test('18 - Impedir reset de mutacion pendiente', () => {
  assert.throws(
    () => resetJournal(pending()),
    /UNSAFE_JOURNAL_RESET/
  );
});

test('19 - Impedir reset durante restauracion', () => {
  assert.throws(
    () => resetJournal(restoring()),
    /UNSAFE_JOURNAL_RESET/
  );
});

test('20 - Reset tras recuperacion verificada', () => {
  const j = restoring();

  assert.deepEqual(
    resetJournal(
      advanceJournal(
        j,
        'RECOVERY_VERIFIED',
        report(j)
      )
    ),
    idleJournal()
  );
});

test('21 - Rechazar propietario diferente', () => {
  assert.throws(
    () => assertBinding(prepared(), {
      ...binding,
      owner: 'other-owner'
    }),
    /JOURNAL_LEASE_MISMATCH/
  );
});

test('22 - Rechazar Lease recreado', () => {
  assert.throws(
    () => assertBinding(prepared(), {
      ...binding,
      lease_uid: 'different-uid'
    }),
    /JOURNAL_LEASE_MISMATCH/
  );
});

test('23 - Rechazar otra generacion del Lease', () => {
  assert.throws(
    () => assertBinding(prepared(), {
      ...binding,
      lease_transition: 2
    }),
    /JOURNAL_LEASE_MISMATCH/
  );
});

test('24 - Rechazar IDLE inconsistente', () => {
  assert.throws(
    () => validateJournal({
      ...idleJournal(),
      owner: 'unexpected-owner'
    }),
    /INVALID_IDLE_JOURNAL/
  );
});

test('25 - Rechazar recuperacion sin informe', () => {
  assert.throws(
    () => advanceJournal(
      restoring(),
      'RECOVERY_VERIFIED'
    ),
    /FUNCTIONAL_RECOVERY_NOT_VERIFIED/
  );
});
