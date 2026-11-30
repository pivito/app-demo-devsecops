const express = require('express');
const pino = require('pino');
const pinoHttp = require('pino-http');
const { Pool } = require('pg');
const { version } = require('./package.json');

const app = express();

const environment = process.env.APP_ENV || 'local';
const databaseEnabled = process.env.ENABLE_DATABASE === 'true';

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  base: {
    application: 'app-demo',
    environment,
    version
  }
});

const pool = databaseEnabled
  ? new Pool({
      max: 5,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 10000,
      statement_timeout: 5000,
      query_timeout: 6000
    })
  : null;

function safeErrorCode(error) {
  const code = error?.code;

  return typeof code === 'string' &&
    /^[A-Z0-9_]{1,40}$/.test(code)
    ? code
    : 'UNKNOWN';
}

if (pool) {
  pool.on('error', error => {
    logger.error({
      event: 'database_pool_error',
      errorCode: safeErrorCode(error)
    }, 'Error en el pool de PostgreSQL');
  });
}

// Logging HTTP estructurado
app.use(pinoHttp({
  logger,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]'
    ],
    censor: '[REDACTED]'
  },
  serializers: {
    req(req) {
      return {
        method: req.method,
        url: req.url
      };
    },
    res(res) {
      return {
        statusCode: res.statusCode
      };
    }
  }
}));

app.use(express.json({ limit: '16kb' }));

// Endpoints existentes
app.get('/', (req, res) => {
  res.send(
    'Laboratorio DevSecOps v3 - Desplegado con Jenkins y Argo CD'
  );
});

app.get('/health', (req, res) => {
  res.json({ status: 'UP' });
});

app.get('/version', (req, res) => {
  res.json({
    application: 'app-demo',
    version,
    environment
  });
});

// Endpoint de observabilidad existente
if (process.env.ENABLE_TEST_ENDPOINTS === 'true') {
  app.get('/test-error', (req, res) => {
    req.log.error(
      { test: true },
      'Error HTTP 500 generado para validar observabilidad'
    );

    res.status(500).json({
      error: 'Simulated internal server error',
      environment
    });
  });
}

// Gestion controlada de errores de PostgreSQL
function databaseError(req, res, error, operation) {
  req.log.error({
    event: 'database_operation_failed',
    dependency: 'postgresql',
    operation,
    errorCode: safeErrorCode(error)
  }, 'Operacion PostgreSQL fallida');

  return res.status(503).json({
    error: 'DATABASE_OPERATION_FAILED',
    dependency: 'postgresql'
  });
}

// Endpoints habilitados exclusivamente
// en entornos con PostgreSQL
if (databaseEnabled) {

  // Comprobacion de la dependencia
  app.get('/health/db', async (req, res) => {
    try {
      await pool.query('SELECT 1');

      res.json({
        status: 'UP',
        dependency: 'postgresql'
      });
    } catch (error) {
      databaseError(req, res, error, 'health');
    }
  });

  // Crear un elemento persistente
  app.post('/api/items', async (req, res) => {
    const { name, quantity } = req.body || {};

    if (
      typeof name !== 'string' ||
      name.trim().length === 0 ||
      name.trim().length > 120 ||
      !Number.isInteger(quantity) ||
      quantity < 0 ||
      quantity > 1000000
    ) {
      return res.status(400).json({
        error: 'INVALID_ITEM'
      });
    }

    try {
      const result = await pool.query(
        `INSERT INTO items (name, quantity)
         VALUES ($1, $2)
         RETURNING id, name, quantity`,
        [name.trim(), quantity]
      );

      req.log.info({
        event: 'database_operation_success',
        dependency: 'postgresql',
        operation: 'create_item'
      }, 'Elemento creado');

      res.status(201).json(result.rows[0]);

    } catch (error) {
      databaseError(req, res, error, 'create_item');
    }
  });

  // Recuperar un elemento persistente
  app.get('/api/items/:id', async (req, res) => {
    const id = Number(req.params.id);

    if (
      !/^[1-9][0-9]*$/.test(req.params.id) ||
      !Number.isSafeInteger(id) ||
      id > 2147483647
    ) {
      return res.status(400).json({
        error: 'INVALID_ITEM_ID'
      });
    }

    try {
      const result = await pool.query(
        `SELECT id, name, quantity
         FROM items
         WHERE id = $1`,
        [id]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({
          error: 'ITEM_NOT_FOUND'
        });
      }

      req.log.info({
        event: 'database_operation_success',
        dependency: 'postgresql',
        operation: 'get_item'
      }, 'Elemento recuperado');

      res.json(result.rows[0]);

    } catch (error) {
      databaseError(req, res, error, 'get_item');
    }
  });
}

// Arranque y apagado controlado
if (require.main === module) {
  const server = app.listen(3000, () => {
    logger.info({
      port: 3000,
      databaseEnabled
    }, 'Servidor iniciado');
  });

  let shuttingDown = false;

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal }, 'Apagado controlado');

    const deadline = setTimeout(() => {
      process.exit(1);
    }, 10000);

    deadline.unref();

    try {
      await new Promise((resolve, reject) => {
        server.close(error =>
          error ? reject(error) : resolve()
        );
      });

      if (pool) {
        await pool.end();
      }

      clearTimeout(deadline);
      process.exit(0);

    } catch (error) {
      logger.error({
        errorCode: safeErrorCode(error)
      }, 'Error durante el apagado');

      process.exit(1);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app;
