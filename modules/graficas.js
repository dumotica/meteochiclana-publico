'use strict';
// Gráficas de las tarjetas y rosa de los vientos (11-dic-2026). Solo lectura de registros; caché 2-10 min.
// /serie?var=temp|hum|viento|racha|lluvia|presion|solar&rango=24h|7d
// /rosa?rango=24h|30d|365d  → 16 direcciones SIN calmas (viento_avg > 0), % Levante / Poniente.
//   Hasta feb-2026 cada registro vale 15 min y desde mar-2026, 1 min: la rosa pondera por minutos.
const { pool } = require('./config');

const VARS = {
    temp:    { col: 'temp_out',       agg: 'AVG', unidad: '°C' },
    hum:     { col: 'hum_out',        agg: 'AVG', unidad: '%' },
    viento:  { col: 'viento_avg',     agg: 'AVG', unidad: 'km/h' },
    racha:   { col: 'viento_racha',   agg: 'MAX', unidad: 'km/h', filtro: 'viento_racha <= 150' },  // > 150 = fallo del sensor
    lluvia:  { col: 'lluvia',         agg: 'SUM', unidad: 'mm' },
    presion: { col: 'presion',        agg: 'AVG', unidad: 'hPa' },
    solar:   { col: 'radiacion_solar', agg: 'AVG', unidad: 'W/m²' },
};
const RANGOS = { '24h': { horas: 24, cubo: 600 }, '7d': { horas: 168, cubo: 3600 } };
const DIRS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const LEVANTE = ['NE', 'ENE', 'E', 'ESE', 'SE'], PONIENTE = ['SW', 'WSW', 'W', 'WNW', 'NW'];
const CAMBIO_RESOLUCION = '2026-03-04 22:45:00';   // hasta aquí un registro cada 15 min; luego uno por minuto

const cache = new Map();
async function conCache(clave, ms, fn) {
    const c = cache.get(clave);
    if (c && Date.now() - c.ts < ms) return c.data;
    const data = await fn();
    cache.set(clave, { data, ts: Date.now() });
    return data;
}

async function serie(v, rango) {
    const V = VARS[v], R = RANGOS[rango];
    if (!V || !R) return null;
    return conCache(`s:${v}:${rango}`, 2 * 60 * 1000, async () => {
        const [rows] = await pool.query(
            `SELECT DATE_FORMAT(MIN(fecha_hora), '%Y-%m-%dT%H:%i') t, ROUND(${V.agg}(${V.col}), 2) v
             FROM registros WHERE fecha_hora >= NOW() - INTERVAL ${R.horas} HOUR AND ${V.col} IS NOT NULL ${V.filtro ? 'AND ' + V.filtro : ''}
             GROUP BY FLOOR(UNIX_TIMESTAMP(fecha_hora) / ${R.cubo}) ORDER BY t`);
        const puntos = rows.map(r => [r.t, r.v === null ? null : Number(r.v)]);
        const vals = puntos.map(p => p[1]).filter(x => x !== null);
        return { var: v, rango, unidad: V.unidad, puntos,
                 min: vals.length ? Math.min(...vals) : null, max: vals.length ? Math.max(...vals) : null,
                 total: v === 'lluvia' ? Math.round(vals.reduce((a, b) => a + b, 0) * 10) / 10 : undefined };
    });
}

async function rosa(rango) {
    const horas = { '24h': 24, '30d': 720, '365d': 8760 }[rango];
    if (!horas) return null;
    return conCache(`r:${rango}`, rango === '24h' ? 5 * 60 * 1000 : 60 * 60 * 1000, async () => {
        const [rows] = await pool.query(
            `SELECT viento_dir d, SUM(IF(fecha_hora < ?, 15, 1)) minutos, ROUND(AVG(viento_avg), 1) medio
             FROM registros WHERE fecha_hora >= NOW() - INTERVAL ${horas} HOUR AND viento_avg > 0 AND viento_dir IS NOT NULL
             GROUP BY viento_dir`, [CAMBIO_RESOLUCION]);
        const [[calma]] = await pool.query(
            `SELECT COALESCE(SUM(IF(fecha_hora < ?, 15, 1)), 0) minutos FROM registros
             WHERE fecha_hora >= NOW() - INTERVAL ${horas} HOUR AND viento_avg = 0`, [CAMBIO_RESOLUCION]);
        const porDir = Object.fromEntries(rows.map(r => [r.d, { minutos: Number(r.minutos), medio: Number(r.medio) }]));
        const total = rows.reduce((a, r) => a + Number(r.minutos), 0);
        const pct = (lista) => total ? Math.round(lista.reduce((a, d) => a + (porDir[d] ? porDir[d].minutos : 0), 0) / total * 1000) / 10 : null;
        return {
            rango, horas_con_viento: Math.round(total / 6) / 10, horas_calma: Math.round(Number(calma.minutos) / 6) / 10,
            dirs: DIRS.map(d => ({ d, pct: total && porDir[d] ? Math.round(porDir[d].minutos / total * 1000) / 10 : 0, medio: porDir[d] ? porDir[d].medio : null })),
            levante: pct(LEVANTE), poniente: pct(PONIENTE),
        };
    });
}

function registerRoutes(app) {
    app.get('/serie', async (req, res) => {
        try { const s = await serie(String(req.query.var || ''), String(req.query.rango || '24h')); s ? res.json(s) : res.status(400).json({ error: 'variable o rango no válidos' }); }
        catch (e) { res.json({ error: 'sin datos' }); }
    });
    app.get('/rosa', async (req, res) => {
        try { const r = await rosa(String(req.query.rango || '30d')); r ? res.json(r) : res.status(400).json({ error: 'rango no válido' }); }
        catch (e) { res.json({ error: 'sin datos' }); }
    });
}

module.exports = { registerRoutes, serie, rosa };
