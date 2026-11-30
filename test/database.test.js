const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

function inspectRoutes(enabled) {
  const result = spawnSync(process.execPath, ['-e', `
    const app = require('./index');

    const routes = app.router.stack
      .filter(layer => layer.route)
      .map(layer => layer.route.path);

    process.stdout.write(JSON.stringify(routes));
  `], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      ENABLE_DATABASE: enabled ? 'true' : 'false'
    }
  });

  assert.equal(result.status, 0, result.stderr);

  return JSON.parse(result.stdout);
}

test('PostgreSQL esta deshabilitado por defecto', () => {
  const result = spawnSync(process.execPath, ['-e', `
    delete process.env.ENABLE_DATABASE;

    const app = require('./index');

    const exists = app.router.stack.some(
      layer => layer.route?.path === '/api/items'
    );

    process.stdout.write(String(exists));
  `], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'false');
});

test('Las rutas PostgreSQL se habilitan explicitamente', () => {
  const routes = inspectRoutes(true);

  assert.ok(routes.includes('/health/db'));
  assert.ok(routes.includes('/api/items'));
  assert.ok(routes.includes('/api/items/:id'));
});

test('Las rutas PostgreSQL pueden deshabilitarse', () => {
  const routes = inspectRoutes(false);

  assert.ok(!routes.includes('/health/db'));
  assert.ok(!routes.includes('/api/items'));
  assert.ok(!routes.includes('/api/items/:id'));
});

test('La API rechaza entradas invalidas sin consultar PostgreSQL', () => {
  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const app = require('./index');

    const server = app.listen(0, async () => {
      try {
        const base =
          'http://127.0.0.1:' + server.address().port;

        const response = await fetch(base + '/api/items', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            name: '',
            quantity: -1
          })
        });

        assert.equal(response.status, 400);

        const body = await response.json();

        assert.equal(body.error, 'INVALID_ITEM');

        const invalidId = await fetch(
          base + '/api/items/invalid'
        );

        assert.equal(invalidId.status, 400);

      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      } finally {
        server.close();
      }
    });
  `], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      ENABLE_DATABASE: 'true'
    }
  });

  assert.equal(result.status, 0, result.stderr);
});
