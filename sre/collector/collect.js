'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const NAMESPACE = 'sre-lab';

const PROFILE = process.env.EVIDENCE_PROFILE || 'full';

const ARTIFACT_DIR =
  process.env.ARTIFACT_DIR || 'sre-artifacts';

const PHASE = process.env.SRE_PHASE || 'baseline';

const BASE_URL =
  process.env.BASE_URL || 'http://127.0.0.1:18080';

const KUBECONFIG = process.env.SRE_KUBECONFIG;

const evidence = [];

const allowedCodes = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '28P01',
  '28000',
  '3D000',
  '42P01',
  '42501',
  '53300',
  '57P01',
  '57P02',
  '57P03',
  'UNKNOWN'
]);

const allowedEventReasons = new Set([
  'FailedScheduling',
  'FailedMount',
  'FailedAttachVolume',
  'FailedCreate',
  'Failed',
  'BackOff',
  'Unhealthy',
  'Evicted',
  'OOMKilling'
]);

function add(id, source, data) {
  evidence.push({
    id,
    source,
    available: true,
    data
  });
}

function unavailable(id, source) {
  evidence.push({
    id,
    source,
    available: false,
    data: null
  });
}

function kubectl(args) {
  if (!KUBECONFIG) {
    throw new Error('Missing readonly kubeconfig');
  }

  return execFileSync('kubectl', [
    '--kubeconfig', KUBECONFIG,
    '--namespace', NAMESPACE,
    '--request-timeout=10s',
    ...args
  ], {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function getJson(args) {
  return JSON.parse(kubectl([...args, '-o', 'json']));
}

function collect(id, source, fn) {
  try {
    add(id, source, fn());
  } catch {
    unavailable(id, source);
  }
}

function safeHostname(value) {
  if (
    typeof value === 'string' &&
    value.length <= 253 &&
    /^[a-zA-Z0-9.-]+$/.test(value)
  ) {
    return value;
  }

  return null;
}

function podSummary(pod) {
  const statuses = pod.status?.containerStatuses || [];

  const phase = pod.status?.phase;

  return {
    phase: [
      'Pending',
      'Running',
      'Succeeded',
      'Failed',
      'Unknown'
    ].includes(phase) ? phase : 'Unknown',

    ready: (pod.status?.conditions || []).some(
      condition =>
        condition.type === 'Ready' &&
        condition.status === 'True'
    ),

    restart_count: statuses.reduce(
      (total, container) =>
        total + (container.restartCount || 0),
      0
    ),

    terminating: Boolean(
      pod.metadata?.deletionTimestamp
    )
  };
}

function collectPods(label) {
  const result = getJson([
    'get', 'pods', '-l', label
  ]);

  return {
    count: result.items.length,
    pods: result.items.map(podSummary)
  };
}

async function main() {
  if (!['full', 'minimal'].includes(PROFILE)) {
    throw new Error('Invalid evidence profile');
  }

  if (!['baseline', 'incident', 'recovery'].includes(PHASE)) {
    throw new Error('Invalid functional phase');
  }

  if (PROFILE === 'full' && !KUBECONFIG) {
    throw new Error('Readonly kubeconfig required');
  }

  fs.mkdirSync(ARTIFACT_DIR, {
    recursive: true,
    mode: 0o700
  });

  // E01: Functional test
  const report = JSON.parse(fs.readFileSync(
    path.join(ARTIFACT_DIR, `${PHASE}.json`),
    'utf8'
  ));

  if (
    report.phase !== PHASE ||
    report.method !== 'GET' ||
    !/^\/api\/items\/[1-9][0-9]*$/.test(report.path) ||
    !Number.isInteger(report.http_status) ||
    !Number.isFinite(Date.parse(report.timestamp))
  ) {
    throw new Error('Invalid functional report');
  }

  add('E01', 'functional_test', {
    method: 'GET',
    operation: 'get_item',
    http_status: report.http_status,
    matches_baseline: report.matches_baseline === true,
    database_error:
      report.response?.error === 'DATABASE_OPERATION_FAILED' &&
      report.response?.dependency === 'postgresql'
  });

  // E02: Process health
  try {
    const response = await fetch(
      `${BASE_URL}/health`,
      {
        signal: AbortSignal.timeout(5000)
      }
    );

    const body = await response.json();

    add('E02', 'application_health', {
      http_status: response.status,
      status: body.status === 'UP' ? 'UP' : 'UNKNOWN'
    });

  } catch {
    unavailable('E02', 'application_health');
  }

  if (PROFILE === 'full') {

    // E03: PostgreSQL configuration
    collect('E03', 'deployment_configuration', () => {
      const deployment = getJson([
        'get', 'deployment', 'app-sre'
      ]);

      const container =
        deployment.spec.template.spec.containers.find(
          item => item.name === 'app'
        );

      const hostname = container?.env?.find(
        item => item.name === 'PGHOST'
      )?.value;

      return {
        postgres_hostname: safeHostname(hostname)
      };
    });

    // E04: API replicas
    collect('E04', 'deployment_status', () => {
      const deployment = getJson([
        'get', 'deployment', 'app-sre'
      ]);

      return {
        desired_replicas: deployment.spec.replicas,
        ready_replicas:
          deployment.status?.readyReplicas || 0,
        available_replicas:
          deployment.status?.availableReplicas || 0
      };
    });

    // E05: PostgreSQL replicas
    collect('E05', 'statefulset_status', () => {
      const statefulset = getJson([
        'get', 'statefulset', 'postgres'
      ]);

      return {
        desired_replicas: statefulset.spec.replicas,
        current_replicas:
          statefulset.status?.currentReplicas || 0,
        ready_replicas:
          statefulset.status?.readyReplicas || 0
      };
    });

    // E06: PostgreSQL endpoints
    collect('E06', 'postgres_endpoints', () => {
      const result = getJson([
        'get', 'endpointslices',
        '-l', 'kubernetes.io/service-name=postgres'
      ]);

      const endpoints = result.items.flatMap(
        slice => slice.endpoints || []
      );

      return {
        total_endpoints: endpoints.length,
        ready_endpoints: endpoints.filter(
          endpoint =>
            endpoint.conditions?.ready === true &&
            endpoint.conditions?.terminating !== true
        ).length
      };
    });

    // E07: API pods
    collect('E07', 'application_pods', () =>
      collectPods('app=app-sre')
    );

    // E08: PostgreSQL pods
    collect('E08', 'postgres_pods', () =>
      collectPods('app=postgres')
    );

    // E09: Sanitized application logs
    collect('E09', 'application_database_errors', () => {
      const since = new Date(
        Date.parse(report.timestamp) - 30000
      ).toISOString();

      const logs = kubectl([
        'logs',
        '-l', 'app=app-sre',
        '-c', 'app',
        '--since-time=' + since,
        '--tail=500',
        '--max-log-requests=5'
      ]);

      const errors = [];

      for (const line of logs.split('\n')) {
        try {
          const entry = JSON.parse(line);

          if (
            entry.event !== 'database_operation_failed' ||
            entry.dependency !== 'postgresql' ||
            entry.operation !== 'get_item' ||
            entry.req?.url !== report.path
          ) {
            continue;
          }

          errors.push({
            operation: 'get_item',
            error_code: allowedCodes.has(entry.errorCode)
              ? entry.errorCode
              : 'UNKNOWN'
          });

        } catch {
          // Ignore non-JSON log entries.
        }
      }

      return {
        error_count: errors.length,
        errors: errors.slice(-10)
      };
    });

    // E10: Expected PostgreSQL service
    collect('E10', 'postgres_service', () => {
      const service = getJson([
        'get', 'service', 'postgres'
      ]);

      return {
        expected_hostname:
          'postgres.sre-lab.svc.cluster.local',
        ports: (service.spec?.ports || []).map(
          port => port.port
        )
      };
    });

    // E11: Recent warning events
    collect('E11', 'kubernetes_warning_events', () => {
      const result = getJson([
        'get', 'events',
        '--field-selector=type=Warning'
      ]);

      const cutoff = Date.now() - 300000;

      const events = result.items.filter(event => {
        const timestamp =
          event.series?.lastObservedTime ||
          event.lastTimestamp ||
          event.eventTime ||
          event.metadata?.creationTimestamp;

        return Date.parse(timestamp) >= cutoff;
      });

      return {
        warning_count: events.length,
        reasons: [...new Set(events.map(event =>
          allowedEventReasons.has(event.reason)
            ? event.reason
            : 'OTHER'
        ))]
      };
    });
  }

  const output = {
    schema_version: '1.0',
    collected_at: new Date().toISOString(),
    namespace: NAMESPACE,
    evidence
  };

  const outputPath = path.join(
    ARTIFACT_DIR,
    'evidence.json'
  );

  const temporaryPath = `${outputPath}.${process.pid}.tmp`;

  fs.writeFileSync(
    temporaryPath,
    JSON.stringify(output, null, 2) + '\n',
    {
      mode: 0o600,
      flag: 'wx'
    }
  );

  fs.renameSync(temporaryPath, outputPath);

  console.log(JSON.stringify(output, null, 2));

  console.log(
    `Evidence collected: ${evidence.length}`
  );

  console.log(
    `Available: ${evidence.filter(e => e.available).length}`
  );
}

main().catch(() => {
  console.error('ERROR: Evidence collection failed');
  process.exitCode = 1;
});
