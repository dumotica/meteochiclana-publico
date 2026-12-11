'use strict';
const axios  = require('axios');
const { pool, DAVIS_URL } = require('./config');
const { estructurarDatosPantalla } = require('./helpers');

// ── Open-Meteo pronóstico ─────────────────────────────────────────────────────
const CHICLANA_LAT = 36.4167;
const CHICLANA_LON = -6.1500;
let cachePron = { data: null, ts: 0 };

const WMO_DESC = {
    0:'Despejado', 1:'Mayormente despejado', 2:'Parcialmente nublado', 3:'Cubierto',
    45:'Niebla', 48:'Niebla con escarcha',
    51:'Llovizna leve', 53:'Llovizna moderada', 55:'Llovizna intensa',
    61:'Lluvia leve', 63:'Lluvia moderada', 65:'Lluvia intensa',
    71:'Nieve leve', 73:'Nieve moderada', 75:'Nieve intensa',
    80:'Chubascos leves', 81:'Chubascos moderados', 82:'Chubascos intensos',
    95:'Tormenta', 96:'Tormenta con granizo', 99:'Tormenta con granizo intenso',
};

async function fetchPronostico() {
    const ahora = Date.now();
    if (cachePron.data && (ahora - cachePron.ts) < 30 * 60 * 1000) return cachePron.data;

    const url = `https://api.open-meteo.com/v1/forecast?latitude=${CHICLANA_LAT}&longitude=${CHICLANA_LON}` +
        `&hourly=temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,windspeed_10m,winddirection_10m,weathercode,shortwave_radiation` +
        `&daily=weathercode,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,windspeed_10m_max,winddirection_10m_dominant,sunrise,sunset,shortwave_radiation_sum` +
        `&wind_speed_unit=kmh&timezone=Europe%2FMadrid&forecast_days=16`;

    const r = await axios.get(url, { timeout: 8000 });
    const h = r.data.hourly, d = r.data.daily;

    const horario = h.time.map((t, i) => ({
        fecha_hora: t, temp: h.temperature_2m[i], hum: h.relative_humidity_2m[i],
        prob_lluvia: h.precipitation_probability[i], lluvia: h.precipitation[i],
        viento: h.windspeed_10m[i], viento_dir: h.winddirection_10m[i],
        radiacion: h.shortwave_radiation[i], estado: WMO_DESC[h.weathercode[i]] || 'Desconocido',
    }));

    const diario = d.time.map((t, i) => ({
        fecha: t, estado: WMO_DESC[d.weathercode[i]] || 'Desconocido',
        temp_max: d.temperature_2m_max[i], temp_min: d.temperature_2m_min[i],
        lluvia: d.precipitation_sum[i], prob_lluvia: d.precipitation_probability_max[i],
        viento_max: d.windspeed_10m_max[i], viento_dir: d.winddirection_10m_dominant[i],
        amanecer: d.sunrise[i], anochecer: d.sunset[i], radiacion: d.shortwave_radiation_sum[i],
    }));

    cachePron.data = { horario, diario, actualizado: new Date().toISOString() };
    cachePron.ts = ahora;
    return cachePron.data;
}

// ── Registrar rutas ───────────────────────────────────────────────────────────
function registerRoutes(app) {
    // Pronóstico Open-Meteo
    app.get('/pronostico', async (req, res) => {
        try { res.json(await fetchPronostico()); }
        catch(e) {
            // Si Open-Meteo falla, servir la ultima version buena en vez de un error vacio.
            // Antes devolvia { error } y quien lo consumia veia 0 dias: eso rompia el
            // watchdog de prevision de JARVIS (17 fallos "no encuentro el dia de manana")
            // y dejaba al optimizador de la piscina sin el ajuste por calor, en silencio.
            // Mismo patron que /tiempo-real con la Davis. Se marca 'obsoleto' para no
            // hacer pasar por fresco un dato viejo.
            if (cachePron.data) {
                return res.json(Object.assign({}, cachePron.data, {
                    obsoleto: true,
                    edad_min: Math.round((Date.now() - cachePron.ts) / 60000),
                    error_ultima_actualizacion: e.message
                }));
            }
            res.json({ error: e.message, diario: [], horario: [] });
        }
    });

    // Cache de datos Davis — solo para fallback si Davis offline
    let cacheDavis = { datos: null, ts: 0 };

    // Datos tiempo real estación Davis
    app.get('/tiempo-real', async (req, res) => {
        // 11-dic-2026: con muchas visitas a la vez no se pregunta a la Davis más de una vez cada 15 s
        if (cacheDavis.datos && Date.now() - cacheDavis.ts < 15000) return res.json(cacheDavis.datos);
        try {
            const r = await axios.get(DAVIS_URL, { timeout: 3000 });
            const c = r.data.data.conditions;
            const datos = estructurarDatosPantalla(
                c,
                c.find(x => x.data_structure_type === 1),
                c.find(x => x.data_structure_type === 3),
                c.find(x => x.data_structure_type === 4)
            );
            // Añadir tendencia de presión 3h desde BD
            try {
                const [[tp]] = await pool.query(`
                    SELECT ROUND(
                        (SELECT AVG(presion) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE)
                        - (SELECT AVG(presion) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 185 MINUTE AND NOW() - INTERVAL 175 MINUTE)
                    , 1) AS tend_pres
                `);
                datos.tend_pres = tp.tend_pres !== null ? parseFloat(tp.tend_pres) : null;
            } catch(e) { datos.tend_pres = null; }
            cacheDavis = { datos, ts: Date.now() };
            res.json(datos);
        } catch(e) {
            // Si Davis offline, servir cache
            if (cacheDavis.datos) return res.json(cacheDavis.datos);
            res.json({ error: 'Offline' });
        }
    });

    // Tendencias (comparación con 1h/3h atrás)
    app.get('/tendencias', async (req, res) => {
        try {
            const [[r]] = await pool.query(`
                SELECT
                    (SELECT AVG(temp_out)        FROM registros WHERE fecha_hora BETWEEN NOW()-INTERVAL 65 MINUTE AND NOW()-INTERVAL 55 MINUTE) AS temp_1h,
                    (SELECT AVG(hum_out)         FROM registros WHERE fecha_hora BETWEEN NOW()-INTERVAL 65 MINUTE AND NOW()-INTERVAL 55 MINUTE) AS hum_1h,
                    (SELECT AVG(presion)         FROM registros WHERE fecha_hora BETWEEN NOW()-INTERVAL 185 MINUTE AND NOW()-INTERVAL 175 MINUTE) AS pres_3h,
                    (SELECT AVG(viento_avg)      FROM registros WHERE fecha_hora BETWEEN NOW()-INTERVAL 35 MINUTE AND NOW()-INTERVAL 25 MINUTE) AS viento_30m,
                    (SELECT AVG(radiacion_solar) FROM registros WHERE fecha_hora BETWEEN NOW()-INTERVAL 65 MINUTE AND NOW()-INTERVAL 55 MINUTE) AS solar_1h,
                    (SELECT AVG(temp_out)        FROM registros WHERE fecha_hora >= NOW()-INTERVAL 5 MINUTE) AS temp_now,
                    (SELECT AVG(hum_out)         FROM registros WHERE fecha_hora >= NOW()-INTERVAL 5 MINUTE) AS hum_now,
                    (SELECT AVG(presion)         FROM registros WHERE fecha_hora >= NOW()-INTERVAL 5 MINUTE) AS pres_now,
                    (SELECT AVG(viento_avg)      FROM registros WHERE fecha_hora >= NOW()-INTERVAL 5 MINUTE) AS viento_now,
                    (SELECT AVG(radiacion_solar) FROM registros WHERE fecha_hora >= NOW()-INTERVAL 5 MINUTE) AS solar_now
            `);
            const t = (now, prev, u) => {
                if (now == null || prev == null) return 'stable';
                return (now - prev) > u ? 'up' : (now - prev) < -u ? 'down' : 'stable';
            };
            const d = (now, prev) => (now != null && prev != null) ? +(now - prev).toFixed(1) : null;
            res.json({
                temp:   { t: t(r.temp_now,   r.temp_1h,    0.3), delta: d(r.temp_now,   r.temp_1h),   ref: '1h'   },
                hum:    { t: t(r.hum_now,    r.hum_1h,     1.0), delta: d(r.hum_now,    r.hum_1h),    ref: '1h'   },
                pres:   { t: t(r.pres_now,   r.pres_3h,    0.3), delta: d(r.pres_now,   r.pres_3h),   ref: '3h'   },
                viento: { t: t(r.viento_now, r.viento_30m, 1.0), delta: d(r.viento_now, r.viento_30m),ref: '30min'},
                solar:  { t: t(r.solar_now,  r.solar_1h,   10),  delta: d(r.solar_now,  r.solar_1h),  ref: '1h'   },
            });
        } catch(e) { res.json({ error: e.message }); }
    });

    // ── Datos extra para alertas avanzadas ────────────────────────────────────
    // ── Tendencia extendida para predicción meteorológica ────────────────────
    app.get('/tendencia-extendida', async (req, res) => {
        try {
            const [[r]] = await pool.query(`
                SELECT
                    -- Presión actual
                    (SELECT ROUND(AVG(presion),1) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE) AS pres_ahora,
                    -- Tendencias de presión
                    ROUND((SELECT AVG(presion) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE)
                        - (SELECT AVG(presion) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 65 MINUTE AND NOW() - INTERVAL 55 MINUTE), 1) AS tend_1h,
                    ROUND((SELECT AVG(presion) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE)
                        - (SELECT AVG(presion) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 185 MINUTE AND NOW() - INTERVAL 175 MINUTE), 1) AS tend_3h,
                    ROUND((SELECT AVG(presion) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE)
                        - (SELECT AVG(presion) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 365 MINUTE AND NOW() - INTERVAL 355 MINUTE), 1) AS tend_6h,
                    ROUND((SELECT AVG(presion) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE)
                        - (SELECT AVG(presion) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 725 MINUTE AND NOW() - INTERVAL 715 MINUTE), 1) AS tend_12h,
                    -- Humedad actual y tendencia 3h
                    (SELECT ROUND(AVG(hum_out),1) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE) AS hum_ahora,
                    ROUND((SELECT AVG(hum_out) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE)
                        - (SELECT AVG(hum_out) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 185 MINUTE AND NOW() - INTERVAL 175 MINUTE), 1) AS hum_tend_3h,
                    -- Temperatura actual y tendencia 3h
                    (SELECT ROUND(AVG(temp_out),1) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE) AS temp_ahora,
                    ROUND((SELECT AVG(temp_out) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE)
                        - (SELECT AVG(temp_out) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 185 MINUTE AND NOW() - INTERVAL 175 MINUTE), 1) AS temp_tend_3h,
                    -- Presión mínima de las últimas 12h (indicador de tormenta pasada)
                    (SELECT ROUND(MIN(presion),1) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 12 HOUR) AS pres_min_12h,
                    -- Presión hace 12h para contexto
                    (SELECT ROUND(AVG(presion),1) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 725 MINUTE AND NOW() - INTERVAL 715 MINUTE) AS pres_hace_12h
            `);

            // Interpretación automática para el Oráculo
            const interpretacion = [];
            if (r.tend_3h <= -3) interpretacion.push('BORRASCA INMINENTE: presión cayendo muy rápido');
            else if (r.tend_3h <= -1.5) interpretacion.push('Tiempo empeorando: presión en descenso');
            else if (r.tend_3h <= -0.5) interpretacion.push('Ligero deterioro posible');
            else if (r.tend_3h >= 3) interpretacion.push('MEJORA CLARA: presión subiendo rápido');
            else if (r.tend_3h >= 1.5) interpretacion.push('Tiempo mejorando: presión en ascenso');
            else interpretacion.push('Presión estable: sin cambios bruscos previstos');

            if (r.hum_ahora >= 90) interpretacion.push('Humedad muy alta — ambiente saturado, lluvia probable');
            else if (r.hum_ahora >= 80) interpretacion.push('Humedad elevada — condiciones propicias para lluvia');

            if (r.tend_12h <= -4) interpretacion.push('Sistema activo: la presión lleva 12h cayendo — frente en paso');
            else if (r.tend_12h >= 4) interpretacion.push('Alta presión consolidándose — buen tiempo probable');

            res.json({
                presion: {
                    ahora: r.pres_ahora,
                    hace_12h: r.pres_hace_12h,
                    minimo_12h: r.pres_min_12h,
                    tendencia_1h: r.tend_1h,
                    tendencia_3h: r.tend_3h,
                    tendencia_6h: r.tend_6h,
                    tendencia_12h: r.tend_12h
                },
                humedad: {
                    ahora: r.hum_ahora,
                    tendencia_3h: r.hum_tend_3h
                },
                temperatura: {
                    ahora: r.temp_ahora,
                    tendencia_3h: r.temp_tend_3h
                },
                interpretacion,
                actualizado: new Date().toISOString()
            });
        } catch(e) { res.json({ error: e.message }); }
    });

    // 11-dic-2026: caché de 30 s (pregunta a la Davis local en cada visita)
    let cacheAlertas = { data: null, ts: 0 };
    app.get('/alertas-data', async (req, res) => {
        if (cacheAlertas.data && Date.now() - cacheAlertas.ts < 30000) return res.json(cacheAlertas.data);
        try {
            // Lluvia última hora directo desde Davis (rainfall_last_60_min × rain_size en mm)
            let lluvia_hora = 0;
            try {
                const dr = await axios.get(DAVIS_URL, { timeout: 3000 });
                const sExt = dr.data.data.conditions.find(x => x.data_structure_type === 1);
                if (sExt) {
                    // 11-dic-2026: códigos de WeatherLink Live: 1 = 0,01" (0,254 mm, el nuestro), 2 = 0,2 mm, 3 = 0,1 mm, 4 = 0,001".
                    // Antes 1 → 0,2 mm: la lluvia de la última hora salía un 21 % baja.
                    const rain_size_mm = ({ 1: 0.254, 2: 0.2, 3: 0.1, 4: 0.0254 })[sExt.rain_size] ?? 0.254;
                    lluvia_hora = parseFloat(((sExt.rainfall_last_60_min || 0) * rain_size_mm).toFixed(1));
                }
            } catch(e) {}
            const [[q2]] = await pool.query(`
                SELECT ROUND(
                    (SELECT AVG(presion) FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE)
                    -
                    (SELECT AVG(presion) FROM registros WHERE fecha_hora BETWEEN NOW() - INTERVAL 185 MINUTE AND NOW() - INTERVAL 175 MINUTE)
                , 1) AS tend_pres
            `);
            const [[q3]] = await pool.query(`
                SELECT COUNT(*) AS dias_calor
                FROM (
                    SELECT DATE(fecha_hora) AS dia, MAX(temp_out) AS tmax
                    FROM registros
                    WHERE fecha_hora >= NOW() - INTERVAL 10 DAY
                    GROUP BY DATE(fecha_hora)
                    ORDER BY dia DESC
                ) t
                WHERE tmax >= 35
                  AND dia > COALESCE(
                    (SELECT MAX(DATE(fecha_hora)) FROM registros
                     WHERE fecha_hora >= NOW() - INTERVAL 10 DAY
                     GROUP BY DATE(fecha_hora)
                     HAVING MAX(temp_out) < 35
                     ORDER BY 1 DESC LIMIT 1),
                    '2000-01-01'
                  )
            `);
            // Temperatura mínima prevista esta noche desde Open-Meteo
            let q4 = { temp_min_18h: null };
            try {
                const pron = await fetchPronostico();
                const ahora = new Date();
                const nocturnas = pron.horario.filter(h => {
                    const fh = new Date(h.fecha_hora);
                    const diffH = (fh - ahora) / 3600000;
                    // 11-dic-2026: antes solo 18-24 h; la mínima se da de madrugada
                    return diffH >= 0 && diffH <= 14 && (fh.getHours() >= 18 || fh.getHours() <= 8);
                });
                if (nocturnas.length > 0) {
                    q4.temp_min_18h = Math.min(...nocturnas.map(h => h.temp));
                }
            } catch(e) {}

            const datosAlertas = {
                lluvia_hora:  lluvia_hora,
                tend_pres:    q2.tend_pres !== null ? parseFloat(q2.tend_pres) : 0,
                dias_calor:   parseInt(q3.dias_calor) || 0,
                temp_min_18h: q4.temp_min_18h !== null ? parseFloat(q4.temp_min_18h) : null,
            };
            // 11-dic-2026: avisos oficiales de AEMET del litoral gaditano (lee el paquete que descarga JARVIS)
            try { datosAlertas.aemet = require('./aemet').avisosAemet(); } catch (e) { datosAlertas.aemet = { ok: false, avisos: [] }; }
            cacheAlertas = { data: datosAlertas, ts: Date.now() };
            res.json(datosAlertas);
        } catch(e) { res.json({ error: e.message, lluvia_hora: 0, tend_pres: 0, dias_calor: 0, temp_min_18h: null }); }
    });

    // ── Extremos de hoy con su hora (11-dic-2026) ────────────────────────────────
    // Una fila por métrica con ORDER BY ... LIMIT 1 sobre idx_fecha (~40 ms); caché 60 s.
    // Rachas > 150 km/h se descartan: fallo del anemómetro (209,2 km/h el 5-dic-2026; la real más alta es 77).
    let cacheExtremos = { data: null, ts: 0 };
    app.get('/hoy-extremos', async (req, res) => {
        if (cacheExtremos.data && Date.now() - cacheExtremos.ts < 60000) return res.json(cacheExtremos.data);
        try {
            const uno = async (sql) => (await pool.query(sql))[0][0] || null;
            const [tmax, tmin, racha, lluvia] = await Promise.all([
                uno(`SELECT temp_out v, DATE_FORMAT(fecha_hora,'%H:%i') h FROM registros WHERE fecha = CURDATE() AND temp_out IS NOT NULL ORDER BY temp_out DESC, fecha_hora LIMIT 1`),
                uno(`SELECT temp_out v, DATE_FORMAT(fecha_hora,'%H:%i') h FROM registros WHERE fecha = CURDATE() AND temp_out IS NOT NULL ORDER BY temp_out ASC, fecha_hora LIMIT 1`),
                uno(`SELECT viento_racha v, viento_racha_dir d, DATE_FORMAT(fecha_hora,'%H:%i') h FROM registros WHERE fecha = CURDATE() AND viento_racha IS NOT NULL AND viento_racha <= 150 ORDER BY viento_racha DESC, fecha_hora LIMIT 1`),
                uno(`SELECT ROUND(MAX(IF(lluvia_intensidad <= 787, lluvia_intensidad, NULL)) * 0.254, 1) v FROM registros WHERE fecha = CURDATE()`),
            ]);
            const data = { tmax, tmin, racha, lluvia_int_max: lluvia ? lluvia.v : null };
            cacheExtremos = { data, ts: Date.now() };
            res.json(data);
        } catch(e) { res.json({ error: 'sin datos' }); }
    });

    // ── Datos curiosos para barra de estado ─────────────────────────────────────
    // 11-dic-2026: 7 recorridos de toda la tabla (~1,3 s) en cada visita → caché de 30 min (y por día)
    let cacheCuriosos = { data: null, ts: 0, dia: '' };
    app.get('/datos-curiosos', async (req, res) => {
        const diaCache = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });
        if (cacheCuriosos.data && cacheCuriosos.dia === diaCache && Date.now() - cacheCuriosos.ts < 30 * 60 * 1000) return res.json(cacheCuriosos.data);
        try {
            const hoy = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });
            const [mes, dia] = [hoy.slice(5,7), hoy.slice(8,10)];

            const curiosos = [];

            // Récord temperatura máxima para este día del año
            const [[recMax]] = await pool.query(`
                SELECT ROUND(MAX(temp_out),1) AS valor, YEAR(fecha_hora) AS anio
                FROM registros
                WHERE MONTH(fecha_hora) = ? AND DAY(fecha_hora) = ?
                AND DATE(fecha_hora) < CURDATE()
                GROUP BY YEAR(fecha_hora)
                ORDER BY valor DESC LIMIT 1
            `, [parseInt(mes), parseInt(dia)]);
            if (recMax?.valor != null)
                curiosos.push({ icono: '🌡️', texto: `Récord de calor para hoy: ${recMax.valor}°C (${recMax.anio})` });

            // Récord temperatura mínima para este día del año
            const [[recMin]] = await pool.query(`
                SELECT ROUND(MIN(temp_out),1) AS valor, YEAR(fecha_hora) AS anio
                FROM registros
                WHERE MONTH(fecha_hora) = ? AND DAY(fecha_hora) = ?
                AND DATE(fecha_hora) < CURDATE()
                GROUP BY YEAR(fecha_hora)
                ORDER BY valor ASC LIMIT 1
            `, [parseInt(mes), parseInt(dia)]);
            if (recMin?.valor != null)
                curiosos.push({ icono: '🧊', texto: `Récord de frío para hoy: ${recMin.valor}°C (${recMin.anio})` });

            // Comparativa temp ahora vs ayer a esta hora
            const [[compAyer]] = await pool.query(`
                SELECT ROUND(AVG(temp_out),1) AS temp_ayer
                FROM registros
                WHERE fecha_hora BETWEEN NOW() - INTERVAL 25 HOUR AND NOW() - INTERVAL 23 HOUR
            `);
            const [[tempAhora]] = await pool.query(`
                SELECT ROUND(AVG(temp_out),1) AS temp_now
                FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE
            `);
            if (compAyer?.temp_ayer != null && tempAhora?.temp_now != null) {
                const diff = +(tempAhora.temp_now - compAyer.temp_ayer).toFixed(1);
                const signo = diff > 0 ? '+' : '';
                const emoji = diff > 2 ? '🔆' : diff < -2 ? '❄️' : '↔️';
                curiosos.push({ icono: emoji, texto: `Vs ayer a esta hora: ${signo}${diff}°C (hoy ${tempAhora.temp_now}°C · ayer ${compAyer.temp_ayer}°C)` });
            }

            // Lluvia acumulada este mes vs mismo mes año anterior
            const [[lluviaMes]] = await pool.query(`
                SELECT ROUND(SUM(lluvia),1) AS total
                FROM registros
                WHERE YEAR(fecha_hora) = YEAR(CURDATE()) AND MONTH(fecha_hora) = MONTH(CURDATE())
            `);
            const [[lluviasMesAnterior]] = await pool.query(`
                SELECT ROUND(SUM(lluvia),1) AS total
                FROM registros
                WHERE YEAR(fecha_hora) = YEAR(CURDATE())-1 AND MONTH(fecha_hora) = MONTH(CURDATE())
                AND DAY(fecha_hora) <= DAY(CURDATE())
            `);
            if (lluviaMes?.total != null) {
                const txt = lluviasMesAnterior?.total != null
                    ? `Lluvia este mes: ${lluviaMes.total} mm (mismo periodo ${new Date().getFullYear()-1}: ${lluviasMesAnterior.total} mm)`
                    : `Lluvia acumulada este mes: ${lluviaMes.total} mm`;
                curiosos.push({ icono: '🌧️', texto: txt });
            }

            // Racha máxima registrada para este día del año
            const [[rachaRec]] = await pool.query(`
                SELECT ROUND(MAX(viento_racha),1) AS valor, YEAR(fecha_hora) AS anio
                FROM registros
                WHERE MONTH(fecha_hora) = ? AND DAY(fecha_hora) = ?
                AND DATE(fecha_hora) < CURDATE()
                GROUP BY YEAR(fecha_hora)
                ORDER BY valor DESC LIMIT 1
            `, [parseInt(mes), parseInt(dia)]);
            if (rachaRec?.valor != null)
                curiosos.push({ icono: '💨', texto: `Racha máxima para hoy: ${rachaRec.valor} km/h (${rachaRec.anio})` });

            // Presión media histórica para este día
            const [[presMedia]] = await pool.query(`
                SELECT ROUND(AVG(presion),1) AS media
                FROM registros
                WHERE MONTH(fecha_hora) = ? AND DAY(fecha_hora) = ?
                AND DATE(fecha_hora) < CURDATE()
            `, [parseInt(mes), parseInt(dia)]);
            const [[presAhora]] = await pool.query(`
                SELECT ROUND(AVG(presion),1) AS ahora
                FROM registros WHERE fecha_hora >= NOW() - INTERVAL 5 MINUTE
            `);
            if (presMedia?.media != null && presAhora?.ahora != null) {
                const diff = +(presAhora.ahora - presMedia.media).toFixed(1);
                const signo = diff > 0 ? '+' : '';
                curiosos.push({ icono: '🌬️', texto: `Presión hoy: ${presAhora.ahora} hPa (media histórica para este día: ${presMedia.media} hPa, ${signo}${diff})` });
            }

            cacheCuriosos = { data: { curiosos }, ts: Date.now(), dia: diaCache };
            res.json({ curiosos });
        } catch(e) {
            res.json({ curiosos: [], error: e.message });
        }
    });

    // ── Calidad del aire y polen (Open-Meteo) ────────────────────────────────
    let cacheAire = { data: null, ts: 0 };

    app.get("/aire", async (req, res) => {
        const ahora = Date.now();
        if (cacheAire.data && (ahora - cacheAire.ts) < 15 * 60 * 1000) return res.json(cacheAire.data);
        try {
            const url = "https://air-quality-api.open-meteo.com/v1/air-quality" +
                "?latitude=36.4167&longitude=-6.15&timezone=Europe/Madrid" +
                "&current=european_aqi,pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone," +
                "alder_pollen,birch_pollen,grass_pollen,mugwort_pollen,olive_pollen,ragweed_pollen" +
                "&hourly=european_aqi,pm10,pm2_5,grass_pollen,olive_pollen,mugwort_pollen" +
                "&forecast_days=2";
            const r = await axios.get(url, { timeout: 8000 });
            const c = r.data.current;
            const h = r.data.hourly;
            let ahoraIdx = h.time.findIndex(t => new Date(t) >= new Date());
            if (ahoraIdx < 0) ahoraIdx = 0;   // 11-dic-2026: con -1, slice(-1, 23) quedaba vacío
            const prox24 = h.time.slice(ahoraIdx, ahoraIdx + 24).map((t, i) => ({
                hora: new Date(t).getHours(),
                aqi: h.european_aqi[ahoraIdx + i],
                pm10: h.pm10[ahoraIdx + i],
                pm25: h.pm2_5[ahoraIdx + i],
                gramineas: h.grass_pollen[ahoraIdx + i],
                olivo: h.olive_pollen[ahoraIdx + i],
                artemisa: (h.mugwort_pollen || [])[ahoraIdx + i] || 0,
            }));
            const picoGramineas = Math.max(...prox24.map(x => x.gramineas || 0));
            const picoOlivo = Math.max(...prox24.map(x => x.olivo || 0));
            const resultado = {
                actual: {
                    aqi: c.european_aqi, pm10: c.pm10, pm25: c.pm2_5,
                    co: c.carbon_monoxide, no2: c.nitrogen_dioxide,
                    so2: c.sulphur_dioxide, o3: c.ozone,
                    polen: {
                        gramineas: c.grass_pollen, olivo: c.olive_pollen,
                        abedul: c.birch_pollen, aliso: c.alder_pollen,
                        artemisa: c.mugwort_pollen, ambrosia: c.ragweed_pollen
                    }
                },
                pico24h: { gramineas: picoGramineas, olivo: picoOlivo },
                horario: prox24,
                actualizado: new Date().toISOString()
            };
            cacheAire = { data: resultado, ts: ahora };
            res.json(resultado);
            // Guardar en BD
            try {
                await pool.query(
                    "INSERT INTO registros_aire (aqi, pm25, pm10, o3, no2, so2, co, polen_gramineas, polen_olivo, polen_abedul, polen_aliso, polen_artemisa, polen_ambrosia) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    [c.european_aqi, c.pm2_5, c.pm10, c.ozone, c.nitrogen_dioxide, c.sulphur_dioxide, c.carbon_monoxide, c.grass_pollen, c.olive_pollen, c.birch_pollen, c.alder_pollen, c.mugwort_pollen, c.ragweed_pollen]
                );
            } catch(e) { console.warn("[aire] Error guardando:", e.message); }
        } catch(e) { res.json({ error: e.message }); }
    });

    // ── Polling automático calidad del aire cada 15 min ──────────────────────
    async function pollAire() {
        try {
            const url = "https://air-quality-api.open-meteo.com/v1/air-quality" +
                "?latitude=36.4167&longitude=-6.15&timezone=Europe/Madrid" +
                "&current=european_aqi,pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone," +
                "alder_pollen,birch_pollen,grass_pollen,mugwort_pollen,olive_pollen,ragweed_pollen";
            const r = await axios.get(url, { timeout: 8000 });
            const c = r.data.current;
            await pool.query(
                "INSERT INTO registros_aire (aqi, pm25, pm10, o3, no2, so2, co, polen_gramineas, polen_olivo, polen_abedul, polen_aliso, polen_artemisa, polen_ambrosia) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                [c.european_aqi, c.pm2_5, c.pm10, c.ozone, c.nitrogen_dioxide, c.sulphur_dioxide, c.carbon_monoxide, c.grass_pollen, c.olive_pollen, c.birch_pollen, c.alder_pollen, c.mugwort_pollen, c.ragweed_pollen]
            );
        } catch(e) { console.warn("[aire] Poll error:", e.message); }
    }
    setTimeout(pollAire, 30000);
    setInterval(pollAire, 15 * 60 * 1000);
}

module.exports = { fetchPronostico, registerRoutes };
