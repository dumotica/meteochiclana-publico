'use strict';
const CAMBIO_RESOLUCION = '2026-03-04 22:45:00';   // hasta aquí un registro cada 15 min; desde el 4-mar-2026 22:52, uno por minuto
const PESO = `IF(fecha_hora < '${CAMBIO_RESOLUCION}', 15, 1)`;   // minutos que representa cada registro
// Resumen diario (11-dic-2026): una fila por día en meteo_pascual.resumen_diario, calculada de registros.
// - Hasta feb-2026 hay un registro cada 15 min (con máx/mín del intervalo en temp_out_max/min); desde mar-2026, cada minuto.
// - Rachas > 150 km/h se descartan (fallo del anemómetro: 209,2 km/h el 5-dic-2026; la real más alta es 77).
// - Se recalculan hoy y ayer al arrancar y cada 15 min (sin cron). Histórico: node tools/resumen_diario.js --todo
// - /anio-hidrologico: lluvia desde el 1 de octubre frente a la media de los años hidrológicos completos.
const { pool } = require('./config');

const RACHA_MAX_FIABLE = 150;

async function recalcularDia(fecha) {
    const q = async (sql) => (await pool.query(sql, [fecha]))[0][0] || {};
    const a = await q(`SELECT COUNT(*) n,
            MAX(COALESCE(temp_out_max, temp_out)) tmax, MIN(COALESCE(temp_out_min, temp_out)) tmin, AVG(temp_out) tmed,
            AVG(hum_out) hmed, MIN(hum_out) hmin,
            AVG(presion) pmed, MIN(presion) pmin, MAX(presion) pmax,
            SUM(lluvia) ll, MAX(IF(lluvia_intensidad <= 787, lluvia_intensidad, NULL)) * 0.254 llint,   -- > 200 mm/h = pico falso del sensor
            AVG(viento_avg) vmed, SUM(IF(viento_avg = 0, ${PESO}, 0)) ncalma, SUM(${PESO}) nmin,
            SUM(IF(radiacion_solar >= 120, ${PESO}, 0)) nsol, MAX(radiacion_solar) radmax, MAX(uv_index) uvmax
        FROM registros WHERE fecha = ?`);
    if (!a.n) return false;
    // 11-dic-2026: minutos por la HORA de cada registro, no por cuántas filas hay (a las 01:40 el día lleva 100 de 1 min,
    // un corte también baja la cuenta, y el 4-mar-2026 mezcla los dos tipos)
    const min = fecha < CAMBIO_RESOLUCION.slice(0, 10) ? 15 : 1;   // solo informativo (columna min_por_registro)
    const tmax = await q(`SELECT TIME(fecha_hora) h FROM registros WHERE fecha = ? AND COALESCE(temp_out_max, temp_out) IS NOT NULL ORDER BY COALESCE(temp_out_max, temp_out) DESC, fecha_hora LIMIT 1`);
    const tmin = await q(`SELECT TIME(fecha_hora) h FROM registros WHERE fecha = ? AND COALESCE(temp_out_min, temp_out) IS NOT NULL ORDER BY COALESCE(temp_out_min, temp_out) ASC, fecha_hora LIMIT 1`);
    const racha = await q(`SELECT viento_racha v, viento_racha_dir d, TIME(fecha_hora) h FROM registros WHERE fecha = ? AND viento_racha IS NOT NULL AND viento_racha <= ${RACHA_MAX_FIABLE} ORDER BY viento_racha DESC, fecha_hora LIMIT 1`);
    const dom = await q(`SELECT viento_dir d FROM registros WHERE fecha = ? AND viento_avg > 0 AND viento_dir IS NOT NULL GROUP BY viento_dir ORDER BY COUNT(*) DESC LIMIT 1`);
    const r1 = (v) => (v === null || v === undefined) ? null : Math.round(Number(v) * 10) / 10;
    await pool.query(`REPLACE INTO resumen_diario
        (fecha, n_registros, min_por_registro, cobertura_pct, temp_max, hora_tmax, temp_min, hora_tmin, temp_media,
         hum_media, hum_min, presion_media, presion_min, presion_max, lluvia_mm, lluvia_int_max,
         racha_max, racha_dir, hora_racha, viento_medio, dir_dominante, horas_calma, horas_sol, radiacion_max, uv_max)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        fecha, a.n, min, Math.min(100, r1(a.nmin / 14.4)),
        r1(a.tmax), tmax.h || null, r1(a.tmin), tmin.h || null, r1(a.tmed),
        r1(a.hmed), r1(a.hmin), r1(a.pmed), r1(a.pmin), r1(a.pmax), r1(a.ll), r1(a.llint),
        racha.v === undefined ? null : r1(racha.v), racha.d || null, racha.h || null,
        r1(a.vmed), dom.d || null, r1(a.ncalma / 60), r1(a.nsol / 60), r1(a.radmax), r1(a.uvmax),
    ]);
    return true;
}

const fechaMadrid = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });

async function recalcularRecientes() {
    const hoy = new Date();
    const ayer = new Date(hoy.getTime() - 86400000);
    for (const f of [fechaMadrid(ayer), fechaMadrid(hoy)]) {
        try { await recalcularDia(f); } catch (e) { console.warn('[resumen_diario]', f, e.message); }
    }
}

// Año hidrológico (1-oct → 30-sep). Media: años hidrológicos COMPLETOS con datos (cobertura ≥ 90 % de los días).
let cacheHidro = { data: null, ts: 0 };
async function anioHidrologico() {
    if (cacheHidro.data && Date.now() - cacheHidro.ts < 15 * 60 * 1000) return cacheHidro.data;
    const hoy = fechaMadrid(new Date());
    const [Y, M] = [Number(hoy.slice(0, 4)), Number(hoy.slice(5, 7))];
    const inicio = M >= 10 ? Y : Y - 1;                 // año en que empezó el hidrológico actual
    const mmdd = hoy.slice(5);
    const [[act]] = await pool.query(`SELECT ROUND(SUM(lluvia_mm),1) mm, COUNT(lluvia_mm) dias FROM resumen_diario WHERE fecha BETWEEN ? AND ?`, [`${inicio}-10-01`, hoy]);
    const anteriores = [];
    for (let y = inicio - 1; y >= 2000; y--) {
        // 11-dic-2026: solo cuentan los días CON dato de lluvia (el pluviómetro estuvo atascado del 24-ago al 14-nov-2025 → NULL)
        const [[c]] = await pool.query(`SELECT COUNT(*) filas, COUNT(lluvia_mm) dias, ROUND(SUM(lluvia_mm),1) total FROM resumen_diario WHERE fecha BETWEEN ? AND ?`, [`${y}-10-01`, `${y + 1}-09-30`]);
        if (!c.filas) break;
        const nDias = (Date.parse(`${y + 1}-10-01`) - Date.parse(`${y}-10-01`)) / 86400000;
        // misma fecha del año hidrológico (29-feb: se usa el 28)
        const fin = `${mmdd >= '10-01' ? y : y + 1}-${mmdd === '02-29' ? '02-28' : mmdd}`;
        const nVentana = (Date.parse(fin) - Date.parse(`${y}-10-01`)) / 86400000 + 1;
        const [[p]] = await pool.query(`SELECT ROUND(SUM(lluvia_mm),1) mm, COUNT(lluvia_mm) dias FROM resumen_diario WHERE fecha BETWEEN ? AND ?`, [`${y}-10-01`, fin]);
        // cada media usa solo los años con ≥ 90 % de días con dato en SU tramo (p. ej. 2022-23 empieza en diciembre)
        anteriores.push({ anio: `${y}-${String(y + 1).slice(2)}`,
            a_fecha: p.dias >= 0.9 * nVentana ? Number(p.mm) || 0 : null,
            total: c.dias >= 0.9 * nDias ? Number(c.total) || 0 : null });
    }
    const media = (k) => { const v = anteriores.filter(x => x[k] !== null); return v.length ? Math.round(v.reduce((s, x) => s + x[k], 0) / v.length * 10) / 10 : null; };
    const data = {
        anio: `${inicio}-${String(inicio + 1).slice(2)}`, desde: `${inicio}-10-01`,
        mm: act.mm === null ? null : Number(act.mm), dias_con_datos: Number(act.dias),
        media_a_fecha: media('a_fecha'), media_total: media('total'), anios_media: anteriores.filter(x => x.a_fecha !== null).map(x => x.anio), anios_media_total: anteriores.filter(x => x.total !== null).map(x => x.anio), detalle: anteriores,
    };
    cacheHidro = { data, ts: Date.now() };
    return data;
}

function registerRoutes(app) {
    recalcularRecientes();
    setInterval(recalcularRecientes, 15 * 60 * 1000).unref();
    app.get('/anio-hidrologico', async (req, res) => {
        try { res.json(await anioHidrologico()); } catch (e) { res.json({ error: 'sin datos' }); }
    });
}

module.exports = { registerRoutes, recalcularDia, anioHidrologico };
