'use strict';
require('dotenv').config();

const mysql  = require('mysql2/promise');
const express = require('express');

// ── App Express ───────────────────────────────────────────────────────────────
const app  = express();
app.set('etag', false);
const PORT = 3000;

app.use(express.json());
// 24-sep SEGURIDAD: antes se servia TODA la carpeta del proyecto (server.js, modules/config.js con la
// contrasena de la BD, backups .sql.gz, node_modules...). Ahora LISTA BLANCA: paginas .html de la raiz,
// iconos y los ficheros locales que las paginas cargan. Sin index automatico: '/' pasa por la ruta que
// inyecta la semilla (antes express.static entregaba index.html antes y la semilla nunca llegaba).
const __static = express.static(require('path').join(__dirname, '..'), { index: false, dotfiles: 'deny' });
const __PERMITIDOS = new Set(['/icon.png', '/logo.png', '/manifest.json', '/sw.js']);
const __PATRON = /^\/[\w.-]+\.(?:html|png|ico|svg|jpg|jpeg|webp|gif)$/i;
app.use((req, res, next) => ((req.method === 'GET' || req.method === 'HEAD') &&
  (__PERMITIDOS.has(req.path) || __PATRON.test(req.path) || req.path.startsWith('/public/'))) ? __static(req, res, next) : next());

// ── Base de datos ─────────────────────────────────────────────────────────────
const pool = mysql.createPool({
    host:             process.env.DB_HOST,
    user:             process.env.DB_USER,
    password:         process.env.DB_PASSWORD || process.env.DB_PASS,
    database:         process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit:  10,
    dateStrings:      true,
});

// 11-dic-2026: pool SOLO LECTURA para el SQL que escribe el modelo (dbQuery del Oráculo).
// Usuario de solo lectura (ORACULO_DB_USER): SELECT solo sobre registros y resumen_diario y MAX_STATEMENT_TIME 20 s
// (lo impone MariaDB, no un filtro de texto). Sin credenciales no hay pool: dbQuery se niega en vez de usar el usuario principal.
const poolOraculo = (process.env.ORACULO_DB_USER && process.env.ORACULO_DB_PASS) ? mysql.createPool({
    host:             process.env.DB_HOST,
    user:             process.env.ORACULO_DB_USER,
    password:         process.env.ORACULO_DB_PASS,
    database:         process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit:  5,
    dateStrings:      true,
}) : null;

// ── Cerbo GX / Victron ────────────────────────────────────────────────────────
const CERBO_IP   = process.env.CERBO_IP;   // Cerbo GX (Modbus TCP), en .env
const CERBO_PORT = parseInt(process.env.CERBO_PORT || '502');

// ── VRM API ───────────────────────────────────────────────────────────────────
const VRM_ID    = process.env.VRM_INSTALLATION_ID;
const VRM_TOKEN = process.env.VRM_TOKEN;
const VRM_BASE  = 'https://vrmapi.victronenergy.com/v2';

// ── Pushover ──────────────────────────────────────────────────────────────────
const PUSHOVER_TOKEN = process.env.PUSHOVER_TOKEN;
const PUSHOVER_USER  = process.env.PUSHOVER_USER;
const PUSHOVER_HORA  = process.env.PUSHOVER_HORA || '6';

// ── Davis ─────────────────────────────────────────────────────────────────────
const DAVIS_URL = process.env.DAVIS_URL;   // WeatherLink Live: http://<ip>/v1/current_conditions (en .env)

// ── Instalación solar ─────────────────────────────────────────────────────────
// OBSOLETO: solo lo usa modules/energia.js, que ya no se carga (la energía es jarvis-energia, :3010).
// Valores de 2026-05; la instalación actual es 11,68 kWp y 3× US5000 = 14,4 kWh. No usar.
const INSTALACION = {
    wp:        5160,     // Wp instalados (8 × 645W AIKO)
    bat_kwh:   9.6,      // kWh útiles (2 × US5000 Pylontech)
    noct:      44,       // NOCT paneles AIKO (°C)
    coef_temp: -0.003,   // %/°C pérdida por temperatura
};

module.exports = {
    app, PORT, pool, poolOraculo,
    CERBO_IP, CERBO_PORT,
    VRM_ID, VRM_TOKEN, VRM_BASE,
    PUSHOVER_TOKEN, PUSHOVER_USER, PUSHOVER_HORA,
    DAVIS_URL, INSTALACION,
};
