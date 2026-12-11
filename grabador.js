require('dotenv').config();
const mysql = require('mysql2/promise');
const axios = require('axios');

const dbConfig = {
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || process.env.DB_PASS,
    database: process.env.DB_NAME || 'meteo_pascual'
};

const DAVIS_URL = process.env.DAVIS_URL;   // WeatherLink Live: http://<ip>/v1/current_conditions (en .env)
if (!DAVIS_URL) { console.error('Falta DAVIS_URL en .env'); process.exit(1); }

// ── Estado para cálculo delta de lluvia ──────────────────────────────────────
let ultimoAcumulado = null;  // último rainfall_daily conocido (mm)
let ultimaFecha     = null;  // fecha del último registro (YYYY-MM-DD)

function gradosADir(d) {
    if (d === null || d === undefined) return 'N/A';
    const dirs = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
    return dirs[Math.round(d / 22.5) % 16];
}

function extraer(data) {
    const c    = data.conditions || [];
    const sExt = c.find(x => x.data_structure_type === 1) || {};
    const sIn  = c.find(x => x.data_structure_type === 4) || {};
    const sBar = c.find(x => x.data_structure_type === 3) || {};

    const temp_in  = sIn.temp_in  ? parseFloat(((sIn.temp_in  - 32) * 5/9).toFixed(1)) : null;
    const hum_in   = sIn.hum_in   || null;
    const temp_out = sExt.temp    ? parseFloat(((sExt.temp    - 32) * 5/9).toFixed(1)) : null;
    const presion  = sBar.bar_sea_level ? parseFloat((sBar.bar_sea_level * 33.8639).toFixed(1)) : null;
    // 11-dic-2026: viento ausente = null (antes 0 km/h); 0 de verdad sigue siendo 0
    const kmh = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : parseFloat((Number(v) * 1.609).toFixed(1));
    const viento_avg   = kmh(sExt.wind_speed_last);
    // 11-dic-2026: rachas > 150 km/h son fallos del anemómetro (209,2 el 5-dic-2026) → sin dato
    const rachaLeida = kmh(sExt.wind_speed_hi_last_10_min);
    const viento_racha = rachaLeida != null && rachaLeida > 150 ? null : rachaLeida;
    const sensacion    = sExt.thsw_index ? parseFloat(((sExt.thsw_index - 32) * 5/9).toFixed(1)) : temp_out;

    // rainfall_daily en mm directamente (verificado vs WeatherLink)
    // 11-dic-2026: sin dato = null (antes 0 → «delta negativo», el acumulado volvía a 0 y al minuto siguiente se sumaba
    // otra vez toda la lluvia del día, o se descartaba por > 10 mm)
    const _ll = parseFloat(sExt.rainfall_daily);
    const lluvia_acum = Number.isFinite(_ll) ? Math.round(_ll * 0.254 * 100) / 100 : null;

    // rain_rate_last en VUELCOS/HORA (× 0.254 = mm/h). Se guarda sin convertir.
    // 11-dic-2026: > 787 vuelcos/h (200 mm/h) son picos falsos del sensor (hasta 8.229 el 24-ago-2026) → sin dato
    const intLeida = parseFloat(sExt.rain_rate_last) || 0;
    const lluvia_intensidad = intLeida > 787 ? null : intLeida;

    const temp_out_max = sExt.temp_hi ? parseFloat(((sExt.temp_hi - 32) * 5/9).toFixed(1)) : temp_out;
    const temp_out_min = sExt.temp_lo ? parseFloat(((sExt.temp_lo - 32) * 5/9).toFixed(1)) : temp_out;

    return {
        temp_in, hum_in, presion, temp_out, temp_out_max, temp_out_min,
        sensacion_termica: sensacion,
        hum_out:           sExt.hum || null,
        viento_avg, viento_racha,
        viento_dir:       gradosADir(sExt.wind_dir_last),
        viento_racha_dir: viento_racha == null ? null : gradosADir(sExt.wind_dir_at_hi_speed_last_10_min),
        lluvia_acum,
        lluvia_intensidad,
        radiacion_solar: (() => {
        const _r = sExt.solar_rad;
        if (_r === undefined || _r === null || _r === '') return null;
        const _n = Number(_r);
        if (!Number.isFinite(_n)) return null;
        const _h = new Date().getHours(); // sistema Europe/Madrid
        if (_n === 0 && _h >= 10 && _h < 19) return null; // 0 de día = fallo, no noche
        return _n;
      })(),
        solar_max:       sExt.solar_rad || 0,
        uv_index:        sExt.uv_index  || 0
    };
}

async function grabar() {
    let conn;
    try {
        const response = await axios.get(DAVIS_URL, { timeout: 5000 });
        const d = extraer(response.data.data);

        // Día en hora de Madrid: la Davis reinicia rainfall_daily a medianoche LOCAL.
        // (Antes toISOString() = día UTC → reinicio a la 1:00/2:00 y se perdía ese minuto de lluvia.)
        const hoyStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });

        // ── Cálculo delta de lluvia ───────────────────────────────────────────
        let lluvia_delta = 0;

        if (d.lluvia_acum === null) {
            // Sin lectura de lluvia este minuto: no se toca el acumulado; lo caído se sumará en la próxima lectura buena
            console.warn('⚠️ Davis sin rainfall_daily este minuto: lluvia sin dato');
            lluvia_delta = null;
        } else if (ultimoAcumulado === null || ultimaFecha !== hoyStr) {
            console.log(`🔄 Inicializando delta. Acumulado Davis: ${d.lluvia_acum}mm`);
            ultimoAcumulado = d.lluvia_acum;
            ultimaFecha     = hoyStr;
            lluvia_delta    = 0;
        } else {
            const delta = parseFloat((d.lluvia_acum - ultimoAcumulado).toFixed(2));

            if (delta < 0) {
                console.warn(`⚠️ Delta negativo (${delta}mm). Resincronizando.`);
                lluvia_delta = 0;
            } else if (delta > 10) {
                // Spike: >10mm en 1 minuto es fisicamente imposible
                console.warn(`⚠️ Spike de lluvia (${delta}mm en 1 min). Ignorado.`);
                lluvia_delta = 0;
            } else {
                lluvia_delta = delta;
            }

            ultimoAcumulado = d.lluvia_acum;
            ultimaFecha     = hoyStr;
        }

        // ── Insertar en BD ────────────────────────────────────────────────────
        conn = await mysql.createConnection(dbConfig);

        const sql = `INSERT INTO registros
            (fecha, hora, fecha_hora,
             temp_in, hum_in, presion,
             temp_out, temp_out_max, temp_out_min, sensacion_termica, hum_out,
             viento_avg, viento_racha, viento_dir, viento_racha_dir,
             lluvia, lluvia_intensidad,
             radiacion_solar, solar_max, uv_index)
            VALUES
            (CURDATE(), CURTIME(), NOW(),
             ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?,
             ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              temp_in           = VALUES(temp_in),
              hum_in            = VALUES(hum_in),
              presion           = VALUES(presion),
              temp_out          = VALUES(temp_out),
              temp_out_max      = VALUES(temp_out_max),
              temp_out_min      = VALUES(temp_out_min),
              sensacion_termica = VALUES(sensacion_termica),
              hum_out           = VALUES(hum_out),
              viento_avg        = VALUES(viento_avg),
              viento_racha      = VALUES(viento_racha),
              viento_dir        = VALUES(viento_dir),
              viento_racha_dir  = VALUES(viento_racha_dir),
              lluvia            = VALUES(lluvia),
              lluvia_intensidad = VALUES(lluvia_intensidad),
              radiacion_solar   = VALUES(radiacion_solar),
              solar_max         = VALUES(solar_max),
              uv_index          = VALUES(uv_index)`;

        await conn.execute(sql, [
            d.temp_in, d.hum_in, d.presion,
            d.temp_out, d.temp_out_max, d.temp_out_min, d.sensacion_termica, d.hum_out,
            d.viento_avg, d.viento_racha, d.viento_dir, d.viento_racha_dir,
            lluvia_delta, d.lluvia_intensidad,
            d.radiacion_solar, d.solar_max, d.uv_index
        ]);

        console.log(`✅ [${new Date().toLocaleTimeString()}] T:${d.temp_out}°C | V:${d.viento_racha}km/h | Lluvia:+${lluvia_delta}mm (acum:${d.lluvia_acum}mm)`);

    } catch (error) {
        console.error('❌ Error:', error.message);
    } finally {
        if (conn) await conn.end();
    }
}

grabar();
setInterval(grabar, 60000);
