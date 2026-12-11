'use strict';
// Playa — La Barrosa / Sancti Petri (11-dic-2026).
// Mar: Open-Meteo Marine (gratis, sin clave): ola, periodo, dirección, mar de fondo, temperatura del agua y nivel del
// mar cada 15 min (de ahí salen pleamar/bajamar: es un MODELO, aproximado, no la tabla oficial del IHM).
// Viento: el REAL de la Davis (último registro de < 5 min), no el previsto.
// Estado de la playa: reglas fijas y visibles (abajo), sin IA.
const axios = require('axios');
const { pool } = require('./config');

const LAT = 36.37, LON = -6.19;   // frente a La Barrosa
const URL = `https://marine-api.open-meteo.com/v1/marine?latitude=${LAT}&longitude=${LON}` +
    '&hourly=wave_height,wave_period,wave_direction,swell_wave_height,swell_wave_period,sea_surface_temperature' +
    '&minutely_15=sea_level_height_msl&timezone=Europe%2FMadrid&forecast_days=3';

const LEVANTE  = new Set(['NE', 'ENE', 'E', 'ESE', 'SE']);
const PONIENTE = new Set(['SW', 'WSW', 'W', 'WNW', 'NW']);
const DIRS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const gradosADir = (g) => (g == null || !Number.isFinite(Number(g))) ? null : DIRS[Math.round(Number(g) / 22.5) % 16];

// Hora local de Madrid como 'YYYY-MM-DDTHH:MM' (mismo formato que devuelve Open-Meteo con timezone=Europe/Madrid)
const ahoraLocal = () => new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Madrid' }).replace(' ', 'T').slice(0, 16);

let cacheMar = { data: null, ts: 0 };
async function datosMar() {
    if (cacheMar.data && Date.now() - cacheMar.ts < 60 * 60 * 1000) return cacheMar.data;
    try {
        const r = await axios.get(URL, { timeout: 8000 });
        cacheMar = { data: r.data, ts: Date.now() };
    } catch (e) {
        if (!cacheMar.data) throw e;          // sin datos nunca vistos: error; si no, se sirve lo último
    }
    return cacheMar.data;
}

function mareas(m15, desde) {
    const t = m15.time, v = m15.sea_level_height_msl, out = [];
    for (let i = 1; i < v.length - 1; i++) {
        if (v[i] == null || v[i - 1] == null || v[i + 1] == null || t[i] < desde) continue;
        if (v[i] > v[i - 1] && v[i] >= v[i + 1]) out.push({ tipo: 'pleamar', hora: t[i], altura: v[i] });
        else if (v[i] < v[i - 1] && v[i] <= v[i + 1]) out.push({ tipo: 'bajamar', hora: t[i], altura: v[i] });
    }
    return out.slice(0, 4);
}

// Reglas del estado (de peor a mejor). nivel: 3 mala, 2 regular, 1 buena
function estadoPlaya(ola, viento) {
    const motivos = [];
    let nivel = 1;
    const r = viento && Number.isFinite(viento.racha) ? viento.racha : null;
    const lev = viento && LEVANTE.has(viento.dir) && viento.medio > 0;
    const pon = viento && PONIENTE.has(viento.dir) && viento.medio > 0;
    if (ola != null && ola >= 2.0) { nivel = 3; motivos.push(`mar gruesa (${ola.toFixed(1)} m): baño peligroso`); }
    else if (ola != null && ola >= 1.2) { nivel = Math.max(nivel, 2); motivos.push(`oleaje moderado (${ola.toFixed(1)} m)`); }
    if (lev && r >= 50) { nivel = 3; motivos.push(`Levante muy fuerte (rachas de ${Math.round(r)} km/h): arena volando`); }
    else if (lev && r >= 30) { nivel = Math.max(nivel, 2); motivos.push(`Levante (rachas de ${Math.round(r)} km/h): arena molesta en la orilla`); }
    if (pon && r >= 35) { nivel = Math.max(nivel, 2); motivos.push(`Poniente fuerte (rachas de ${Math.round(r)} km/h): mar revuelta`); }
    if (ola == null && !motivos.length) return { nivel: 0, etiqueta: 'Sin datos', motivos: ['sin datos del mar'] };
    const etiqueta = nivel === 3 ? 'Mala' : nivel === 2 ? 'Regular' : 'Buena';
    if (!motivos.length) motivos.push(ola == null ? 'sin datos del mar' : (lev ? 'Levante flojo: mar plana' : pon ? 'Poniente flojo' : 'mar tranquila'));
    return { nivel, etiqueta, motivos };
}

const NOMBRE_DIR = { N: 'Norte', NNE: 'Nornordeste', NNW: 'Nornoroeste', S: 'Sur', SSE: 'Sursureste', SSW: 'Sursuroeste' };

async function playa() {
    const j = await datosMar();
    const ahora = ahoraLocal(), hora = ahora.slice(0, 13) + ':00';
    const h = j.hourly, i = h.time.indexOf(hora);
    if (i < 0) throw new Error('sin datos del mar para esta hora');   // caché o respuesta que no cubre la hora actual
    const n = (arr) => (arr && arr[i] != null) ? Number(arr[i]) : null;
    const mar = {
        hora: h.time[i], ola: n(h.wave_height), periodo: n(h.wave_period), dir_ola: gradosADir(n(h.wave_direction)),
        fondo: n(h.swell_wave_height), periodo_fondo: n(h.swell_wave_period), agua: n(h.sea_surface_temperature),
    };
    let viento = null;
    try {
        const [[w]] = await pool.query(`SELECT viento_avg medio, viento_racha racha, viento_dir dir, DATE_FORMAT(fecha_hora,'%H:%i') hora
            FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE ORDER BY fecha_hora DESC LIMIT 1`);
        if (w) viento = { medio: w.medio == null ? null : Number(w.medio), racha: w.racha == null ? null : Number(w.racha), dir: w.dir, hora: w.hora,
                          tipo: !(w.medio > 0) ? 'calma' : LEVANTE.has(w.dir) ? 'Levante' : PONIENTE.has(w.dir) ? 'Poniente' : (NOMBRE_DIR[w.dir] || w.dir || 'Viento') };
    } catch (e) { /* sin viento: el estado se decide solo con el mar */ }
    return { mar, viento, mareas: j.minutely_15 ? mareas(j.minutely_15, ahora) : [], estado: estadoPlaya(mar.ola, viento),
             fuente: 'Open-Meteo Marine (modelo; mareas aproximadas) + viento real de la estación' };
}

// Texto corto para el contexto del Oráculo (solo se añade si la pregunta habla del mar/playa)
function textoOraculo(p) {
    const m = p.mar, f = (v, d = 1) => v == null ? '?' : Number(v).toFixed(d);
    const mar = `ola ${f(m.ola)} m (periodo ${f(m.periodo, 0)} s, del ${m.dir_ola || '?'}), mar de fondo ${f(m.fondo)} m, agua ${f(m.agua)} °C`;
    const v = p.viento ? `viento real ${f(p.viento.medio)} km/h ${p.viento.tipo} (${p.viento.dir}), racha ${f(p.viento.racha)} km/h` : 'viento: sin dato reciente';
    const mareasTxt = p.mareas.map(x => `${x.tipo} ${x.hora.slice(11, 16)}${x.hora.slice(0, 10) !== m.hora.slice(0, 10) ? ' (' + x.hora.slice(8, 10) + '/' + x.hora.slice(5, 7) + ')' : ''}`).join(', ');
    return `PLAYA_LA_BARROSA (ahora): ${mar}; ${v}; estado ${p.estado.etiqueta}: ${p.estado.motivos.join('; ')}. Mareas aprox. (modelo, no tabla oficial): ${mareasTxt}.`;
}

function registerRoutes(app) {
    app.get('/playa', async (req, res) => {
        try { res.json(await playa()); } catch (e) { res.json({ error: 'sin datos del mar' }); }
    });
}

module.exports = { registerRoutes, playa, textoOraculo, estadoPlaya, mareas };
