'use strict';
const axios = require('axios');
const Anthropic = require('@anthropic-ai/sdk').default;
const { pool, poolOraculo, DAVIS_URL } = require('./config');
const { estructurarDatosPantalla, MAPEO_SENSORES_DB, ipCliente, esInterna } = require('./helpers');

// Quita la especulación que el modelo añade aunque el prompt lo prohíba (04-nov-2026, ni con temperature 0.3):
// incisos ", típico de…", ", probablemente…" y frases que empiezan por esas palabras. Las cifras de la frase se conservan.
function limpiarEspeculacion(t) {
    if (typeof t !== 'string' || !t) return t;
    const PAL = '(?:t[ií]pic[oa]s?|probablemente|seguramente|posiblemente)';
    let s = t.replace(new RegExp('\\s*[,;—–]\\s*' + PAL + '\\b[^.!?\\n]*', 'gi'), '');
    s = s.replace(new RegExp('(^|[.!?]\\s+)' + PAL + '\\b[^.!?\\n]*[.!?]', 'gi'), '$1');
    return s.replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,!?])/g, '$1').trim();
}

// Límite diario de preguntas por IP (cada una cuesta una llamada a la API de Anthropic).
// Las peticiones internas (servidor/LAN, p. ej. tools/test_oraculo*.js) no cuentan para el límite.
const LIMITE_DIARIO_IP = 50;
const { fetchPronostico } = require('./meteo');
const playaMod = require('./playa');
// 11-dic-2026: preguntas de playa/mar → contexto de La Barrosa (y nunca la respuesta rápida de temperatura del aire)
const RE_PLAYA = /\b(playas?|barrosa|sancti|petri|olas?|oleaje|mareas?|pleamar|bajamar|bañ\w*|surf\w*|mar de fondo|agua del mar|temperatura del agua)\b/i;

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const ultimaVariablePorSesion = new Map();

// 04-nov-2026: dias de la prevision por FECHA DE MADRID y con su nombre. Antes: (fecha UTC - ahora)/dia redondeado
// -> por la tarde "manana" (dias_adelante=1) devolvia pasado manana; y sin nombre del dia la IA llamaba
// "viernes 8" al domingo 8.
const DIAS_SEMANA = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
function claveMadrid(d) { return new Date(d).toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' }); }
function diasDesdeHoy(fechaISO) {
    const hoy = Date.parse(claveMadrid(new Date()) + 'T00:00:00Z');
    return Math.round((Date.parse(String(fechaISO).slice(0, 10) + 'T00:00:00Z') - hoy) / 86400000);
}
function etiquetaDia(fechaISO) {
    const d = new Date(String(fechaISO).slice(0, 10) + 'T12:00:00Z');
    const n = diasDesdeHoy(fechaISO);
    const rel = n === 0 ? 'hoy' : n === 1 ? 'mañana' : n === 2 ? 'pasado mañana' : n === -1 ? 'ayer' : n === -2 ? 'anteayer' : null;
    return DIAS_SEMANA[d.getUTCDay()] + ' ' + d.getUTCDate() + (rel ? ' (' + rel + ')' : '');
}

// ═══════════════════════════════════════════════════════════════════════════════
// MEMORIA PERSISTENTE — MariaDB chat_historial
// ═══════════════════════════════════════════════════════════════════════════════

function getSessionId(req) {
    // 04-nov-2026: antes se usaba el primer valor de X-Forwarded-For, que el visitante puede inventar
    // (saltarse el límite o leer el historial de otra IP). Ahora CF-Connecting-IP (ver helpers.ipCliente).
    return 'ip_' + ipCliente(req).replace(/[^a-zA-Z0-9.:]/g, '_');
}

async function consultasHoy(sessionId) {
    const [[{ total }]] = await pool.query(
        `SELECT COUNT(*) AS total FROM chat_historial WHERE session_id = ? AND role = 'user' AND created_at >= CURDATE()`,
        [sessionId]
    );
    return Number(total) || 0;
}

async function cargarHistorial(sessionId) {
    try {
        const [rows] = await pool.query(
            `SELECT role, texto FROM chat_historial
             WHERE session_id = ? AND created_at >= NOW() - INTERVAL 24 HOUR
             ORDER BY id DESC LIMIT 20`,
            [sessionId]
        );
        return rows.reverse().map(r => ({
            role: r.role === 'model' ? 'assistant' : 'user',
            content: r.texto
        }));
    } catch (e) {
        console.warn('[chat] Error cargando historial:', e.message);
        return [];
    }
}

async function guardarMensaje(sessionId, role, texto) {
    try {
        await pool.query(
            'INSERT INTO chat_historial (session_id, role, texto) VALUES (?, ?, ?)',
            [sessionId, role, texto]
        );
    } catch (e) {
        console.warn('[chat] Error guardando mensaje:', e.message);
    }
}

async function limpiarHistorialAntiguo() {
    try {
        const [result] = await pool.query(
            'DELETE FROM chat_historial WHERE created_at < NOW() - INTERVAL 7 DAY'
        );
        if (result.affectedRows > 0) {
            console.log(`[chat] Limpieza: ${result.affectedRows} mensajes antiguos eliminados`);
        }
    } catch (e) {}
}
setInterval(limpiarHistorialAntiguo, 60 * 60 * 1000);

// ── Intercepción directa para variable + año/mes ─────────────────────────────
async function tryConsultaDirecta(pregunta, sessionId) {
    const p = pregunta.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    const variables = [
        { patron: /lluvi|llovio|llover|precipit|\bmm\b|litros|cuanto ha llovido|cuanto llovio/, col: 'lluvia', agregado: 'ROUND(SUM(lluvia),1)', filtro: 'AND lluvia >= 0', formato: (v, periodo) => `En ${periodo} cayeron ${v} mm de lluvia.` },
        { patron: /temperatura maxima|temp maxima|dia mas caluroso|maximo de temperatura|record de calor|temperatura mas alta/, col: 'temp_out_max', agregado: 'ROUND(MAX(temp_out_max),1)', filtro: 'AND temp_out_max IS NOT NULL', formato: (v, periodo) => `La temperatura máxima en ${periodo} fue de ${v}°C.` },
        { patron: /temperatura minima|temp minima|noche mas fria|minimo de temperatura|record de frio|temperatura mas baja/, col: 'temp_out_min', agregado: 'ROUND(MIN(temp_out_min),1)', filtro: 'AND temp_out_min IS NOT NULL', formato: (v, periodo) => `La temperatura mínima en ${periodo} fue de ${v}°C.` },
        { patron: /temperatura media|temp media|temperatura promedio|temperatura exterior|que temperatura|cuanto calor|cuanto frio|temperatura ha/, col: 'temp_out', agregado: 'ROUND(AVG(temp_out),1)', filtro: 'AND temp_out IS NOT NULL', formato: (v, periodo) => `La temperatura media en ${periodo} fue de ${v}°C.` },
        { patron: /humedad media|humedad exterior|humedad promedio|cuanta humedad|humedad ha/, col: 'hum_out', agregado: 'ROUND(AVG(hum_out),1)', filtro: 'AND hum_out IS NOT NULL', formato: (v, periodo) => `La humedad media en ${periodo} fue del ${v}%.` },
        { patron: /presion media|presion promedio|presion barometrica|barometro|presion ha/, col: 'presion', agregado: 'ROUND(AVG(presion),1)', filtro: 'AND presion IS NOT NULL', formato: (v, periodo) => `La presión media en ${periodo} fue de ${v} hPa.` },
        { patron: /viento medio|velocidad media.*viento|viento promedio|velocidad.*viento ha/, col: 'viento_avg', agregado: 'ROUND(AVG(viento_avg),1)', filtro: 'AND viento_avg IS NOT NULL', formato: (v, periodo) => `La velocidad media del viento en ${periodo} fue de ${v} km/h.` },
        { patron: /racha maxima|racha mas fuerte|viento maximo|maximo.*viento|record.*viento|racha ha/, col: 'viento_racha', agregado: 'ROUND(MAX(viento_racha),1)', filtro: 'AND viento_racha IS NOT NULL', formato: (v, periodo) => `La racha máxima de viento en ${periodo} fue de ${v} km/h.` },
        { patron: /radiacion solar|radiacion media|solar media|irradiancia|radiacion ha/, col: 'radiacion_solar', agregado: 'ROUND(AVG(radiacion_solar),1)', filtro: 'AND radiacion_solar IS NOT NULL', formato: (v, periodo) => `La radiación solar media en ${periodo} fue de ${v} W/m².` },
        { patron: /\buv\b|indice uv|uv medio|uv promedio/, col: 'uv_index', agregado: 'ROUND(AVG(uv_index),1)', filtro: 'AND uv_index IS NOT NULL', formato: (v, periodo) => `El índice UV medio en ${periodo} fue de ${v}.` },
    ];

    let variable = variables.find(v => v.patron.test(p));

    const ultimaVariable = ultimaVariablePorSesion.get(sessionId) || null;
    if (!variable && ultimaVariable) {
        const esSeguimiento = /^(y |e |tambien |tb )?(en |del? |el |de |para )?(el )?(ano |year )?(202[2-9]|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)/i.test(pregunta.trim());
        if (esSeguimiento) variable = ultimaVariable;
    }

    if (!variable) return null;

    const esCompleja = /\bvs\b|\bversus\b|comparar|compara|a las \d|las \d.*hora|hora.*\d|mayor.*dia|dia.*mayor|maximo.*dia|dia.*maximo|dias mas|[23456789] dias|dos|tres|cuatro|cinco dias|\bultimo mes\b|\bultimos \d|\bnoches\b|\brocio\b|\bcorrelac|\brelacion entre|\bcoinciden|\binforme|\bresumen|en comun|tenian en|que tenian|que tuvieron|dias con mas|dias con menos|dias de (calor|frio|lluvia|viento|niebla|nieve|humedad|sequia|tormenta)|los \d (dias|meses|anos)|a que hora|que hora|momento exacto|fin de semana|\d y \d de|del \d+\s+y\s+\d+|maximo.*y.*hora|hora.*maximo|cuando.*maximo|cuando.*minimo|con mayor diferencia|presion.*alta|alta.*presion|record.*historico|historico.*record|mas alta.*historia|mas baja.*historia/i.test(p);
    if (esCompleja) return null;
    // No interceptar preguntas compuestas: 2+ años/meses, 2+ variables, o '¿qué día...?', '¿cuándo...?', '¿X o Y?'
    const nAnios = (p.match(/\b(?:19|20)\d{2}\b/g) || []).length;
    const nMeses = (p.match(/(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)/g) || []).length;
    const nVars  = variables.filter(v => v.patron.test(p)).length;
    if (nAnios > 1 || nMeses > 1 || nVars > 1) return null;
    if (/\b(que dia|cual dia|cuando|y cuanto|y que|o en|o el|o la|mas que|menos que|diferencia|racha)\b/.test(p)) return null;
    if (RE_PLAYA.test(pregunta)) return null;
    // 11-dic-2026: «¿cuántos días llovió más de 10 mm?» se contestaba con el TOTAL del año
    if (/\b(cuantos dias|cuantas veces|cuantas horas|cuantos meses|mas de \d|menos de \d|por encima de|por debajo de|superior a|inferior a)/.test(p)) return null;

    // Preguntas que piden detalle → dejar que Claude maneje
    if (/\bcuando\b|\bcuándo\b|\bdia mas\b|\bdía más\b|\bmas lluvios|\bmas frío|\bmas frio|\bmas caluro|\bmas ventoso|\bcual fue|\bcuál fue/i.test(pregunta)) return null;

    const meses = { enero:1, febrero:2, marzo:3, abril:4, mayo:5, junio:6, julio:7, agosto:8, septiembre:9, octubre:10, noviembre:11, diciembre:12 };
    const matchAnio = p.match(/\b((?:19|20)\d{2})\b/);
    const matchMes  = p.match(/(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)/);
    // Fecha con día concreto ("15 de marzo") -> no interceptar, que lo resuelva Claude con dbQuery
    if (/\b\d{1,2}\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)/.test(p)) return null;
    // Año anterior a los registros (desde dic-2022) o futuro
    if (matchAnio) {
        const a = parseInt(matchAnio[1]);
        if (a < 2022) return { respuesta: 'No tengo datos de esa fecha: mis registros empiezan en diciembre de 2022.', sql: '(sin consulta: fecha anterior a los registros)', descripcion: String(a), variable };
        if (a > new Date().getFullYear()) return null;
    }

    let whereClause = null, descripcion = null;

    if (matchAnio && matchMes) {
        const anio = parseInt(matchAnio[1]), mes = meses[matchMes[1]];
        const mesStr = String(mes).padStart(2, '0');
        const mesSig = mes === 12 ? 1 : mes + 1, anioSig = mes === 12 ? anio + 1 : anio;
        whereClause = `fecha >= '${anio}-${mesStr}-01' AND fecha < '${anioSig}-${String(mesSig).padStart(2,'0')}-01'`;
        descripcion = `${matchMes[1]} de ${anio}`;
    } else if (matchAnio) {
        const anio = parseInt(matchAnio[1]);
        whereClause = `fecha >= '${anio}-01-01' AND fecha < '${anio+1}-01-01'`;
        descripcion = `el año ${anio}`;
    } else if (matchMes) {
        const mes = meses[matchMes[1]], ahora = new Date();
        const anio = mes <= ahora.getMonth() + 1 ? ahora.getFullYear() : ahora.getFullYear() - 1;
        const mesStr = String(mes).padStart(2, '0');
        const mesSig = mes === 12 ? 1 : mes + 1, anioSig = mes === 12 ? anio + 1 : anio;
        whereClause = `fecha >= '${anio}-${mesStr}-01' AND fecha < '${anioSig}-${String(mesSig).padStart(2,'0')}-01'`;
        descripcion = `${matchMes[1]} de ${anio}`;
    }

    if (!whereClause) return null;
    const sql = `SELECT ${variable.agregado} AS valor FROM registros WHERE ${whereClause} ${variable.filtro}`;
    try {
        const [rows] = await pool.query(sql);
        const valor = rows[0]?.valor ?? null;
        if (valor === null) return null;
        return { respuesta: variable.formato(valor, descripcion), sql, descripcion, variable };
    } catch(e) { return null; }
}

// ── Tools para Claude ────────────────────────────────────────────────────────
const toolDefinitions = [
    {
        name: 'obtenerRecordHistorico',
        description: 'Obtiene el récord histórico absoluto de un sensor de la estación Davis.',
        input_schema: {
            type: 'object',
            properties: { sensor: { type: 'string', description: 'Nombre del sensor: viento, temp, temp_max, temp_min, lluvia, presion, solar, uv, hum' } },
            required: ['sensor']
        }
    },
    {
        name: 'obtenerMediaMensual',
        description: 'Obtiene la hora del día con mayor media de un sensor para un mes dado.',
        input_schema: {
            type: 'object',
            properties: {
                sensor: { type: 'string', description: 'Nombre del sensor' },
                mes: { type: 'number', description: 'Número de mes (1-12)' }
            },
            required: ['sensor', 'mes']
        }
    },
    {
        name: 'obtenerHorasSol',
        description: 'Calcula horas de sol (radiación > 100 W/m²). Para UN día concreto (p. ej. ayer) usa fecha. dias = últimos N días COMPLETOS sin contar hoy. O bien mes + anio.',
        input_schema: {
            type: 'object',
            properties: {
                fecha: { type: 'string', description: 'Día concreto AAAA-MM-DD (ayer = la fecha de ayer)' },
                dias: { type: 'number', description: 'Últimos N días completos, sin contar hoy' },
                mes: { type: 'number', description: 'Mes (1-12)' },
                anio: { type: 'number', description: 'Año (ej: 2026)' }
            }
        }
    },
    {
        name: 'obtenerPronostico',
        description: 'Obtiene el pronóstico meteorológico de Open-Meteo para Chiclana. Usa para preguntas sobre el futuro.',
        input_schema: {
            type: 'object',
            properties: {
                dias_adelante: { type: 'number', description: '0=hoy, 1=mañana, 2=pasado mañana. Sin valor = próximos 7 días.' },
                hora_inicio: { type: 'number', description: 'Hora inicio franja (0-23)' },
                hora_fin: { type: 'number', description: 'Hora fin franja (0-23)' }
            }
        }
    },
    {
        name: 'dbQuery',
        description: 'Ejecuta una consulta SQL SELECT en la tabla registros de MariaDB. SIEMPRE usar para datos históricos. Columnas: fecha_hora, fecha, hora, temp_out, temp_in, hum_out, hum_in, presion, sensacion_termica, viento_avg, viento_racha, viento_dir, viento_racha_dir, lluvia, lluvia_intensidad, radiacion_solar, solar_max, uv_index, temp_out_max, temp_out_min, et. Lluvia es delta por minuto: usar SUM(lluvia) para totales. lluvia_intensidad está en vuelcos/hora: multiplicar por 0.254 para mm/h. Filtrar siempre con IS NOT NULL. Usar DATE(fecha_hora) o fecha para rangos.',
        input_schema: {
            type: 'object',
            properties: { sql: { type: 'string', description: 'Consulta SQL SELECT sobre la tabla registros' } },
            required: ['sql']
        }
    }
];

function makeTools(fetchPronostico) {
    return {
        async obtenerRecordHistorico({ sensor }) {
            const col = MAPEO_SENSORES_DB[sensor] || 'viento_racha';
            const sql = `SELECT fecha_hora, ${col} AS valor FROM registros WHERE ${col} IS NOT NULL ORDER BY ${col} DESC LIMIT 1`;
            const [rows] = await pool.query(sql);
            return { data: rows, sql_ejecutado: sql };
        },
        async obtenerMediaMensual({ sensor, mes }) {
            const col = MAPEO_SENSORES_DB[sensor] || 'radiacion_solar';
            // 11-dic-2026: 'mes' se metía tal cual en el SQL
            const m = Number(mes);
            if (!Number.isInteger(m) || m < 1 || m > 12) return { error: 'mes debe ser un número entero de 1 a 12' };
            mes = m;
            const sql = `SELECT HOUR(fecha_hora) AS hora, AVG(${col}) AS media FROM registros WHERE MONTH(fecha_hora) = ${mes} AND ${col} IS NOT NULL GROUP BY hora ORDER BY media DESC LIMIT 1`;
            const [rows] = await pool.query(sql);
            return { data: rows, sql_ejecutado: sql };
        },
        async obtenerHorasSol({ fecha, dias, mes, anio }) {
            // 04-nov-2026: antes 'dias' contaba las últimas N×24 h desde AHORA ("ayer" mezclaba ayer y hoy: 6,4 h en vez de 7,4 h)
            const ahora = new Date();
            const mesReal  = (typeof mes === 'number' && mes >= 1 && mes <= 12) ? mes : ahora.getMonth() + 1;
            const anioReal = (typeof anio === 'number' && anio > 2000) ? anio : ahora.getFullYear();
            // 11-dic-2026: de resumen_diario (horas con radiación >= 120 W/m², criterio OMM). Antes COUNT(*)/60 en registros:
            // con los datos de 15 min (hasta feb-2026) salía 15 veces menos (julio 2025: 25 h en vez de 366).
            const base = 'SELECT ROUND(SUM(horas_sol), 1) AS horas_sol, COUNT(*) AS dias FROM resumen_diario WHERE ';
            let sql;
            if (typeof fecha === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
                sql = base + `fecha = '${fecha}'`;
            } else if (dias && !mes) {
                const n = Math.max(1, Math.min(366, Math.round(Number(dias)) || 1));
                sql = base + `fecha >= CURDATE() - INTERVAL ${n} DAY AND fecha < CURDATE()`;
            } else {
                sql = base + `MONTH(fecha) = ${mesReal} AND YEAR(fecha) = ${anioReal}`;
            }
            const [rows] = await pool.query(sql);
            return { data: rows, sql_ejecutado: sql };
        },
        async obtenerPronostico({ dias_adelante, hora_inicio, hora_fin }) {
            const p = await fetchPronostico();
            const ahora = new Date();
            const horario = p.horario.filter(h => {
                const fh = new Date(h.fecha_hora);
                const diffH = (fh - ahora) / 3600000;
                if (dias_adelante !== undefined && diasDesdeHoy(claveMadrid(fh)) !== dias_adelante) return false;
                if (hora_inicio !== undefined && fh.getHours() < hora_inicio) return false;
                if (hora_fin !== undefined && fh.getHours() > hora_fin) return false;
                if (dias_adelante === undefined && diffH < 0) return false;
                return true;
            });
            const diario = p.diario.filter(d => {
                const diffD = diasDesdeHoy(d.fecha);
                return dias_adelante !== undefined ? diffD === dias_adelante : diffD >= 1;
            }).map(d => Object.assign({ dia: etiquetaDia(d.fecha) }, d));
            return { data: { horario: horario.slice(0, 48), diario: diario.slice(0, 8), nota: 'Open-Meteo Chiclana' } };
        },
        async dbQuery({ sql }) {
            if (!/^\s*(SELECT|WITH)\b/i.test(sql || '') || /\b(DELETE|DROP|UPDATE|INSERT|TRUNCATE|ALTER|CREATE|GRANT|RENAME)\b/i.test(sql || '')) return { error: 'Solo se permiten consultas SELECT de lectura', sql_ejecutado: sql };
            if (!sql) return { data: [], sql_ejecutado: 'ERROR: SQL Vacío' };
            // 11-dic-2026: lo que de verdad protege es el usuario de solo lectura del Oráculo (solo SELECT, 20 s);
            // esto solo da un error claro antes de llegar a MariaDB.
            if (/\b(SLEEP|BENCHMARK|LOAD_FILE|GET_LOCK|OUTFILE|DUMPFILE)\b|\bINTO\s+@|\binformation_schema\b|\bmysql\s*\./i.test(sql))
                return { error: 'Consulta no permitida: solo lectura de las tablas registros y resumen_diario', sql_ejecutado: sql };
            if (!poolOraculo) return { error: 'Consultas SQL no disponibles ahora mismo', sql_ejecutado: sql };
            // 11-dic-2026: las correcciones de nombres (fecha→fecha_hora, temp→temp_out…) son para 'registros';
            // en resumen_diario las columnas son otras (fecha, temp_max…) y se pasan tal cual
            let q = /\bresumen_diario\b/i.test(sql) ? sql : sql
                // 11-dic-2026: no tocar el FROM de EXTRACT(YEAR FROM x), TRIM(... FROM x), SUBSTRING(x FROM n)
                .replace(/(?<!\b(?:EXTRACT|TRIM|SUBSTRING|POSITION)\s*\([^()]*)\bFROM\s+(?!resumen_diario\b)[\w_ñáéíóú]+/gi, 'FROM registros')
                .replace(/\btimestamp\b|\bfecha\b(?!_hora|[\s]*[=<>])|(?<!\bfecha_)\bdate\b(?!\s*[\(\-\_])/gi, 'fecha_hora')
                .replace(/\bviento_max_dir\b|\bwind_dir_max\b|\bdir_racha\b|\bwind_direction\b/gi, 'viento_racha_dir')
                .replace(/\bviento_max\b|\bviento_maximo\b|\bwind_max\b/gi, 'viento_racha')
                .replace(/\bracha\b|\bv_racha\b|\bwind_gust\b|\bwind_speed_hi\b/gi, 'viento_racha')
                .replace(/\bviento_med\b|\bv_avg\b|\bwind_avg\b|\bwind_speed_avg\b/gi, 'viento_avg')
                .replace(/\bv_dir\b|\bdireccion\b|\bwind_dir\b/gi, 'viento_dir')
                .replace(/\bsolar\b(?!_rad)|\bradiation\b|\bradiacion\b(?!_solar)/gi, 'radiacion_solar')
                .replace(/\btemp\b(?!_out|_in)|\btemperatura\b|\btemperature\b/gi, 'temp_out')
                .replace(/\bhum\b(?!_out|_in)|\bhumedad\b|\bhumidity\b/gi, 'hum_out')
                .replace(/\bpres\b|\bpressure\b|\bpresion_atm\b|\bbar\b(?!_)/gi, 'presion')
                .replace(/\brain\b|\brainfall\b|\bprecipitacion\b/gi, 'lluvia')
                .replace(/strftime\s*\(\s*['"]%m['"]\s*,\s*fecha_hora\s*\)/gi, 'MONTH(fecha_hora)')
                .replace(/strftime\s*\(\s*['"]%H['"]\s*,\s*fecha_hora\s*\)/gi, 'HOUR(fecha_hora)')
                .replace(/strftime\s*\(\s*['"]%Y['"]\s*,\s*fecha_hora\s*\)/gi, 'YEAR(fecha_hora)')
                .replace(/strftime\s*\(\s*['"]%d['"]\s*,\s*fecha_hora\s*\)/gi, 'DAY(fecha_hora)')
                .replace(/\bmes\b\s*=\s*(\d+)/gi, 'MONTH(fecha_hora) = $1')
                .replace(/\baño\b\s*=\s*(\d+)/gi, 'YEAR(fecha_hora) = $1')
                .replace(/\bdia\b\s*=\s*(\d+)/gi, 'DAY(fecha_hora) = $1')
                .replace(/HOUR\(fecha_hora\)\s+BETWEEN\s+22\s+AND\s+6/gi, '(HOUR(fecha_hora) >= 22 OR HOUR(fecha_hora) <= 6)')
                .replace(/GROUP BY fecha_hora/gi, 'GROUP BY DATE(fecha_hora)')
                .replace(/\bundefined\b/gi, 'NULL')
                .replace(/'Norte'/gi,"'N'").replace(/'Sur'/gi,"'S'").replace(/'Este'/gi,"'E'").replace(/'Oeste'/gi,"'W'")
                .replace(/'Levante'/gi,"'E'").replace(/'Poniente'/gi,"'W'").replace(/'Noreste'/gi,"'NE'")
                .replace(/'Noroeste'/gi,"'NW'").replace(/'Sureste'/gi,"'SE'").replace(/'Suroeste'/gi,"'SW'")
                .replace(/'NNO'/gi,"'NNW'").replace(/'ONO'/gi,"'WNW'").replace(/'OSO'/gi,"'WSW'").replace(/'SSO'/gi,"'SSW'")
                .replace(/\bMONTH\b(?!\s*\()/g, 'MONTH(fecha_hora)')
                .replace(/\bYEAR\b(?!\s*\()/g,  'YEAR(fecha_hora)')
                .replace(/INTERVAL\s+(\d+)\s+MONTH\(fecha_hora\)/gi, 'INTERVAL $1 MONTH')
                .replace(/INTERVAL\s+(\d+)\s+YEAR\(fecha_hora\)/gi,  'INTERVAL $1 YEAR')
                .replace(/fecha\s*>=\s*DATE_SUB\s*\(\s*CURDATE\s*\(\s*\)\s*,\s*INTERVAL\s*1\s*YEAR\s*\)/gi, 'YEAR(fecha) = YEAR(CURDATE())-1')
                .replace(/fecha_hora\s*>=\s*DATE_SUB\s*\(\s*CURDATE\s*\(\s*\)\s*,\s*INTERVAL\s*1\s*YEAR\s*\)/gi, 'YEAR(fecha) = YEAR(CURDATE())-1')
                .replace(/COUNT\s*\(\s*DISTINCT\s+fecha_hora\s*\)/gi, 'COUNT(DISTINCT fecha)')
                .replace(/SELECT\s+TIME\s*\(\s*fecha_hora\s*\)\s+AS\s+(\w+)\s*,\s*MAX\s*\(\s*(\w+)\s*\)\s+AS\s+(\w+)\s+FROM\s+registros\s+WHERE\s+([^G]+?)\s*GROUP\s+BY\s+DATE\s*\(\s*fecha_hora\s*\)\s+ORDER\s+BY\s+\w+\s+DESC\s+LIMIT\s+1/gi,
                    'SELECT TIME(fecha_hora) AS $1, $2 AS $3 FROM registros WHERE $4 ORDER BY $2 DESC LIMIT 1')
                .replace(/SELECT\s+TIME\s*\(\s*fecha_hora\s*\)\s+AS\s+(\w+)\s*,\s*MAX\s*\(\s*(\w+)\s*\)\s+AS\s+(\w+)\s+FROM\s+registros\s+WHERE\s+(.+?)\s+ORDER\s+BY\s+\w+\s+DESC\s+LIMIT\s+1/gi,
                    'SELECT TIME(fecha_hora) AS $1, $2 AS $3 FROM registros WHERE $4 ORDER BY $2 DESC LIMIT 1');

            if (/IN\s*\(\s*SELECT[^)]+LIMIT/i.test(q)) {
                return { error: 'MariaDB no soporta LIMIT dentro de subquery IN(). Usa JOIN con tabla derivada.', sql_ejecutado: q };
            }
            // Trampas de direccion de viento: se rechazan con explicacion para que el modelo reescriba
            {
                const sel = ((q.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\s/i) || [])[1] || '');
                const selSinAgreg = sel.replace(/\b(MAX|MIN|COUNT|AVG|SUM)\s*\([^)]*\)/gi, '');
                if (/\b(MAX|MIN)\s*\(/i.test(sel) && /\bviento_(racha_)?dir\b/i.test(selSinAgreg)) {
                    return { error: 'Consulta rechazada: mezclas MAX/MIN con la direccion sin agregar y MariaDB devolveria la direccion de OTRA fila. Reescribe asi: SELECT fecha_hora, viento_racha, viento_racha_dir FROM registros WHERE ... ORDER BY viento_racha DESC LIMIT 1', sql_ejecutado: q };
                }
                // 11-nov-2026: "¿a qué hora fue la máxima de ayer?" -> MAX(col) + HOUR(fecha_hora) sin agrupar por la hora
                // devolvía la hora de OTRA fila (dijo "las 0h" cuando fue a las 12:11).
                if (/\b(MAX|MIN)\s*\(/i.test(sel)) {
                    const grupo = ((q.match(/GROUP\s+BY\s+([\s\S]+?)(?:\bORDER\s+BY\b|\bHAVING\b|\bLIMIT\b|$)/i) || [])[1] || '');
                    const items = []; let prof = 0, act = '';
                    for (const ch of selSinAgreg) { if (ch === '(') prof++; if (ch === ')') prof--; if (ch === ',' && prof === 0) { items.push(act); act = ''; } else act += ch; }
                    items.push(act);
                    const horaSuelta = items.some(it => {
                        const m = it.match(/\b(HOUR|TIME|MINUTE|DATE_FORMAT)\s*\(\s*fecha_hora\b|^\s*fecha_hora\b/i);
                        if (!m) return false;
                        const alias = (it.match(/\bAS\s+(\w+)\s*$/i) || [])[1];
                        const fn = m[1] || 'fecha_hora';
                        const enGrupo = (alias && new RegExp('\\b' + alias + '\\b', 'i').test(grupo))
                            || (m[1] ? new RegExp('\\b' + fn + '\\s*\\(', 'i').test(grupo) : /(^|,)\s*fecha_hora\b/i.test(grupo));
                        return !enGrupo;
                    });
                    if (horaSuelta) {
                        return { error: 'Consulta rechazada: mezclas MAX/MIN con la hora sin agregar y MariaDB devolveria la hora de OTRA fila. Para saber CUANDO ocurrio un maximo o minimo reescribe asi: SELECT fecha_hora, columna FROM registros WHERE ... ORDER BY columna DESC LIMIT 1 (ASC para el minimo)', sql_ejecutado: q };
                    }
                }
                if (/GROUP\s+BY\s+viento_(racha_)?dir\b/i.test(q) && /COUNT\s*\(/i.test(q) && !/viento_(avg|racha)\s*>\s*0/i.test(q)) {
                    return { error: 'Consulta rechazada: al contar direcciones debes excluir las calmas (en calma la estacion registra N). Anade WHERE viento_avg > 0 (o viento_racha > 0 si agrupas por viento_racha_dir).', sql_ejecutado: q };
                }
            }
            const [rows] = await poolOraculo.query(q);
            const filas = Array.isArray(rows) ? rows.map(r => {
                const o = { ...r };
                for (const [k, v] of Object.entries(r)) {
                    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) o[k + '_dia_semana'] = etiquetaDia(v);
                }
                return o;
            }) : rows;
            return { data: filas, sql_ejecutado: q };
        }
    };
}

// ── Ejecutar tools y hacer loop hasta respuesta final ────────────────────────
async function runToolLoop(messages, systemPrompt, tools, toolImpls, maxIterations = 5) {
    let logsSql = [];

    for (let i = 0; i < maxIterations; i++) {
        const response = await anthropic.messages.create({
            model: 'claude-haiku-5-5',
            // 11-nov-2026: Haiku 5.5 razona antes de responder y ese razonamiento cuenta en max_tokens: con 350
            // devolvía respuestas vacías o cortadas. La brevedad la impone el prompt, no este tope.
            // (Haiku 5.5 no admite temperature; con Haiku 4.5 se usaba 0.3.)
            max_tokens: 2000,
            system: systemPrompt,
            messages: messages,
            tools: toolDefinitions
        });

        // Recoger texto y tool_use blocks
        const textBlocks = response.content.filter(b => b.type === 'text');
        const toolBlocks = response.content.filter(b => b.type === 'tool_use');

        if (toolBlocks.length === 0) {
            // Sin tools, respuesta final
            const texto = textBlocks.map(b => b.text).join('');
            if (!texto.trim()) console.warn('[Oraculo] respuesta vacia, stop_reason:', response.stop_reason);
            return { respuesta: limpiarEspeculacion(texto), logsSql, stopReason: response.stop_reason };
        }

        // Ejecutar cada tool
        const toolResults = [];
        for (const tb of toolBlocks) {
            try {
                const result = await toolImpls[tb.name](tb.input);
                if (result.sql_ejecutado) {
                    logsSql.push(result.sql_ejecutado);
                    console.log("[SQL]", result.sql_ejecutado);
                } else if (tb.name === 'obtenerPronostico') {
                    logsSql.push('PRONOSTICO:Open-Meteo');
                }
                const content = result.error
                    ? JSON.stringify({ error: result.error, sql_intentado: result.sql_ejecutado })
                    : JSON.stringify(result.data);
                toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content });
            } catch (e) {
                toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: JSON.stringify({ error: e.message }), is_error: true });
            }
        }

        // Añadir assistant response + tool results al historial
        messages.push({ role: 'assistant', content: response.content });
        messages.push({ role: 'user', content: toolResults });
    }

    return { respuesta: 'Se alcanzó el límite de iteraciones.', logsSql, stopReason: 'max_iterations' };
}

// ── Registrar rutas ───────────────────────────────────────────────────────────
function registerRoutes(app) {

    app.post('/preguntar', async (req, res) => {
        const { pregunta, fresh } = req.body || {};
        const sessionId = getSessionId(req);
        const interna = esInterna(req);

        // El SQL y los errores internos solo se devuelven a peticiones internas (pruebas, depuración en LAN)
        if (!interna) {
            const jsonOriginal = res.json.bind(res);
            res.json = (obj) => { if (obj && typeof obj === 'object') delete obj.debug; return jsonOriginal(obj); };
        }

        if (typeof pregunta !== 'string' || !pregunta.trim()) return res.json({ respuesta: 'No he recibido ninguna pregunta.' });
        if (pregunta.length > 1000) return res.json({ respuesta: 'La pregunta es demasiado larga. Resúmela un poco, por favor.' });

        // Límite diario real (antes solo se pintaba en la web)
        if (!interna) {
            try {
                if (await consultasHoy(sessionId) >= LIMITE_DIARIO_IP)
                    return res.json({ respuesta: `Has alcanzado el límite de ${LIMITE_DIARIO_IP} consultas de hoy. Vuelve mañana y seguimos hablando del tiempo.` });
            } catch(e) { /* si falla la BD no se bloquea al usuario */ }
        }

        // 11-dic-2026: 'fresh' borraba el historial (y con él el contador del límite diario) a cualquiera:
        // solo lo usan los tests internos.
        if (fresh && interna) {
            ultimaVariablePorSesion.delete(sessionId);
            try { await pool.query('DELETE FROM chat_historial WHERE session_id = ?', [sessionId]); } catch(e) {}
        }

        try {
            const historialChat = await cargarHistorial(sessionId);

            // ── Intercepción directa ──────────────────────────────────────────
            const directa = await tryConsultaDirecta(pregunta, sessionId);
            if (directa) {
                ultimaVariablePorSesion.set(sessionId, directa.variable);
                await guardarMensaje(sessionId, 'user', pregunta);
                await guardarMensaje(sessionId, 'model', 'Sobre ' + directa.descripcion + ': ' + directa.respuesta);
                return res.json({
                    respuesta: directa.respuesta,
                    debug: `RUTA: [PASADO/DIRECTO] | SQL: ${directa.sql}`
                });
            }

            // ── Datos tiempo real Davis ────────────────────────────────────────
            const rD = await axios.get(DAVIS_URL, { timeout: 3000 }).catch(() => null);
            let tr = rD ? estructurarDatosPantalla(
                rD.data.data.conditions,
                rD.data.data.conditions.find(x => x.data_structure_type === 1),
                rD.data.data.conditions.find(x => x.data_structure_type === 3),
                rD.data.data.conditions.find(x => x.data_structure_type === 4)
            ) : {};

            try {
                const pron = await fetchPronostico();
                const ahora = new Date();
                tr.fecha_hora_madrid = ahora.toLocaleString('es-ES', { timeZone: 'Europe/Madrid', dateStyle: 'full', timeStyle: 'short' });
                const hoyMadrid = new Date(ahora.toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' }));
                tr.PRONOSTICO_FUTURO_7dias = pron.diario.filter(d => diasDesdeHoy(d.fecha) >= 1).slice(0, 7)
                    .map(d => ({ dia: etiquetaDia(d.fecha), fecha: d.fecha, temp_max_prevista: d.temp_max, temp_min_prevista: d.temp_min, prob_lluvia: d.prob_lluvia, lluvia_mm_prevista: d.lluvia, viento_max_previsto: d.viento_max, descripcion: d.estado }));
                tr.PRONOSTICO_FUTURO_proximas12h = pron.horario.filter(h => { const fh = new Date(h.fecha_hora); const diffH = (fh - ahora) / 3600000; return diffH >= 0 && diffH <= 12; })
                    .map(h => ({ hora: new Date(h.fecha_hora).getHours(), temp_prevista: h.temp, prob_lluvia: h.prob_lluvia, lluvia_mm_prevista: h.lluvia, viento_previsto: h.viento }));
                // 11-nov-2026: al quitar HOY del diario (04-nov), el Oráculo no tenía la previsión del resto del día y
                // comparaba el temporal de hoy con el sábado. Resto de hoy = desde ahora hasta medianoche (Madrid).
                const hoyClave = claveMadrid(ahora);
                const restoHoy = pron.horario.filter(h => { const fh = new Date(h.fecha_hora); return fh >= ahora && claveMadrid(fh) === hoyClave; });
                if (restoHoy.length) tr.PRONOSTICO_FUTURO_resto_de_hoy = {
                    desde_hora: new Date(restoHoy[0].fecha_hora).getHours(), hasta_hora: 23,
                    lluvia_mm_prevista: +restoHoy.reduce((a, h) => a + (h.lluvia || 0), 0).toFixed(1),
                    prob_lluvia_max: Math.max(...restoHoy.map(h => h.prob_lluvia || 0)),
                    viento_max_previsto: Math.max(...restoHoy.map(h => h.viento || 0))
                };
                tr._LEYENDA = 'Los campos PRONOSTICO_FUTURO_* son PREDICCION (aun NO han ocurrido). El resto de TR_ACTUAL es medicion REAL del sensor. La lluvia ya caida hoy es SOLO lluvia_REAL_hoy_mm. Para valorar el temporal de HOY: lluvia_REAL_hoy_mm (ya caida) + PRONOSTICO_FUTURO_resto_de_hoy (lo que falta); NUNCA lo compares con la prevision de otro dia. La prevision NO incluye presion: no predigas cuando sera la presion minima.';
            } catch(e) {}

            // Lluvia REAL acumulada hoy (medida en BD, nunca pronóstico)
            try {
                const [[lh]] = await pool.query("SELECT ROUND(COALESCE(SUM(lluvia),0),1) AS mm FROM registros WHERE DATE(fecha_hora) = CURDATE()");
                tr.lluvia_REAL_hoy_mm = lh ? Number(lh.mm) : 0;
            } catch(e) {}

            // Calidad del aire y polen (11-nov-2026): lo que ya muestra la web (/aire, caché 15 min). Es modelo Open-Meteo, no sensor propio.
            try {
                const ar = (await axios.get('http://localhost:3000/aire', { timeout: 3000 })).data;
                if (ar && ar.actual) tr.aire_y_polen_MODELO = {
                    fuente: 'Open-Meteo (modelo, NO sensor de la estacion)',
                    indice_calidad_aire_europeo: ar.actual.aqi, pm25: ar.actual.pm25, pm10: ar.actual.pm10, ozono: ar.actual.o3, no2: ar.actual.no2,
                    polen_granos_m3: ar.actual.polen,
                    polen_pico_proximas_24h: ar.pico24h
                };
            } catch(e) {}

            // Inyectar tendencia extendida desde sensores Davis
            try {
                const tendResp = await axios.get('http://localhost:3000/tendencia-extendida', { timeout: 3000 });
                const tend = tendResp.data;
                tr.tendencia_presion = {
                    ahora_hpa: tend.presion.ahora,
                    tend_1h: tend.presion.tendencia_1h,
                    tend_3h: tend.presion.tendencia_3h,
                    tend_6h: tend.presion.tendencia_6h,
                    tend_12h: tend.presion.tendencia_12h,
                    minimo_12h: tend.presion.minimo_12h,
                    humedad_ahora: tend.humedad.ahora,
                    humedad_tend_3h: tend.humedad.tendencia_3h,
                    interpretacion: tend.interpretacion
                };
            } catch(e) {}

            // ── System prompt ──────────────────────────────────────────────────
            const SYSTEM = require('fs').readFileSync(
                require('path').join(__dirname, '..', 'system_prompt.txt'), 'utf8'
            ).trim();

            const tools = makeTools(fetchPronostico);

            // ── Detección de seguimiento ───────────────────────────────────────
            const esSeguimientoChat = historialChat.length >= 2 && /^(¿?(y |e |pero |entonces |o |también |y si )|¿?(cuándo|cuando|a qué|a que|por qué|por que|cuál|cual|cómo|como|qué |que )|en ese|en esa|ese día|esa semana|ese mes|ese año|ese momento|y eso|y esos|y las|y los|y el|y la|^\?|^¿)/i.test(pregunta.trim());

            const meteoPattern = /lluvi|llovió|llovio|llover|llovi|temper|calor|frio|fría|frío|viento|presion|presión|humedad|solar|radiaci|uv|racha|tormenta|granizo|niebla|nieve|heló|helo|helada|rocio|rocío|sensaci|térmic|termic|maxim|máxim|minim|mínim|media|promedio|acumul|intensidad|visibilidad|grados|celsius|mm|km.h/i;
            const refPattern = /dia anterior|dia siguiente|esa semana|ese mes|ese año|esa fecha|ese dia|ese momento|ese día|antes|después|despues|anterior|siguiente|mismo dia|misma fecha|más lluvios|más caluro|más frío|más frio|más ventoso|día más|dia mas|cuál fue|cual fue|qué pasó|que paso|qué temperatura|que temperatura|cómo estuvo|como estuvo/i;
            const historialTexto = historialChat.map(h => h.content || '').join(' ');
            const seguimientoRequiereDB = esSeguimientoChat && (
                meteoPattern.test(pregunta) || refPattern.test(pregunta) || meteoPattern.test(historialTexto)
            );

            // Extraer contexto temporal del historial
            let periodoContexto = '';
            if (esSeguimientoChat && historialChat.length >= 2) {
                const todosTextos = historialChat.map(h => h.content || '').join(' ');
                const matchPeriodo = todosTextos.match(/(?:sobre |de |en )((?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre) de \d{4}|el a.o \d{4}|\d{4})/i);
                if (matchPeriodo) periodoContexto = matchPeriodo[1];
            }

            let fechaContexto = '';
            if (esSeguimientoChat && historialChat.length >= 2) {
                const ultimasRespuestas = historialChat.filter(h => h.role === 'assistant').map(h => h.content || '').join(' ');
                const matchFecha = ultimasRespuestas.match(/\b((?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre) de \d{4}|\d{1,2} de (?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre) de \d{4}|el a.o \d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})/i);
                if (matchFecha) fechaContexto = matchFecha[0];
            }

            const instruccionSeguimiento = esSeguimientoChat
                ? `\n[CONTEXTO: Pregunta de seguimiento sobre ${periodoContexto || 'el tema anterior'}. ${fechaContexto ? 'Fecha específica: ' + fechaContexto + '.' : ''} Filtra tus queries SQL a este período. NO busques en toda la BD. NO uses CURDATE(). PROHIBIDO responder sin SQL para datos históricos.]`
                : '';

            const p_lower = pregunta.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
            const requiereDB = [
                /informe|resumen.*(año|anual|semana|mes)|clima.*ultimo|ultimo.*año/,
                /cuanto llueve.*(aqui|normalmente|habitualmente)/,
                /hace (frio|calor).*(aqui|chiclana|zona|normalmente)/,
                /cuando.*(nevo|nevado|neve)/,
                /ayer fue.*(buen|mal|bueno|malo)/,
                /dias mas calurosos|dias mas frios|dias de calor|dias de frio/,
                /correlaci|relacion entre|coinciden.*dias/,
                /ultima.*(tormenta|lluvia|granizo|nevada|helada|racha|borrasca)/,
                /ultimo.*(dia|mes|año|episodio).*(lluvi|tormenta|calor|frio|viento|granizo)/,
                /record|maximo.*historic|minimo.*historic|jamas|nunca.*tan/,
                /cuantos dias.*(lluvi|calor|frio|viento|niebla|tormenta)/,
                /media.*(historica|mensual|anual)|promedio.*(historico|mensual|anual)/,
                /presion.*(ultima|ultimo|hora|horas|tendencia)|tendencia.*(presion|horas|hora)/,
            ].some(r => r.test(p_lower));

            const debeUsarDB = requiereDB || seguimientoRequiereDB;

            let ctxPlaya = '';
            if (RE_PLAYA.test(pregunta)) { try { ctxPlaya = '\n' + playaMod.textoOraculo(await playaMod.playa()); } catch (e) { ctxPlaya = '\nPLAYA_LA_BARROSA: sin datos del mar ahora mismo.'; } }
            const msgPregunta = debeUsarDB
                ? `TR_ACTUAL: ${JSON.stringify(tr)}${ctxPlaya}\nCONSULTA: ${pregunta}\n[INSTRUCCION CRITICA: REQUIERE dbQuery. PROHIBIDO responder sin ejecutar SQL.]${instruccionSeguimiento}`
                : `TR_ACTUAL: ${JSON.stringify(tr)}${ctxPlaya}\nCONSULTA: ${pregunta}${instruccionSeguimiento}`;

            // Construir mensajes para Claude
            const messages = [...historialChat.slice(-10), { role: 'user', content: msgPregunta }];

            const { respuesta, logsSql } = await runToolLoop(messages, SYSTEM, toolDefinitions, tools);

            const ruta = logsSql.length > 0
                ? `RUTA: [${logsSql.some(s => s.includes('Open-Meteo')) ? 'FUTURO' : 'PASADO'}] | SQL: ${logsSql.join(' | ')}`
                : 'RUTA: [PRESENTE/NO_TOOLS]';

            await guardarMensaje(sessionId, 'user', pregunta);
            await guardarMensaje(sessionId, 'model', respuesta);

            res.json({ respuesta, debug: ruta });
        } catch(e) {
            console.error('[chat] Error:', e.message);
            res.json({ respuesta: 'Error al procesar la consulta.', debug: e.message });
        }
    });

    // Feedback via Resend
    // 11-dic-2026: tope para que no se pueda llenar el correo: 5 por IP y hora, 40 al día en total.
    const feedbackIp = new Map(); let feedbackDia = { dia: '', n: 0 };
    app.post('/feedback', async (req, res) => {
        const { nombre, tipo, mensaje } = req.body || {};
        {
            const ahora = Date.now(), ip = ipCliente(req), dia = new Date().toISOString().slice(0, 10);
            if (feedbackDia.dia !== dia) { feedbackDia = { dia, n: 0 }; feedbackIp.clear(); }
            const lista = (feedbackIp.get(ip) || []).filter(t => ahora - t < 3600000);
            if (lista.length >= 5 || feedbackDia.n >= 40) return res.json({ ok: false, error: 'Has enviado varios mensajes seguidos. Prueba más tarde.' });
            if (typeof mensaje === 'string' && mensaje.trim().length >= 3) { lista.push(ahora); feedbackIp.set(ip, lista); feedbackDia.n++; }
        }
        if (typeof mensaje !== 'string' || mensaje.trim().length < 3) return res.json({ ok: false, error: 'Mensaje vacío' });
        const RESEND_KEY = process.env.RESEND_KEY;
        if (!RESEND_KEY) return res.json({ ok: false, error: 'RESEND_KEY no configurada' });
        // 04-nov-2026: escapar lo que escribe el visitante (antes se metía tal cual como HTML en el email) y acotar tamaños
        const esc = (s) => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
        const tipoOk   = ['Fallo', 'Sugerencia', 'Consulta', 'Otro'].includes(tipo) ? tipo : 'Otro';
        const nombreOk = esc(String(nombre || 'Anónimo').slice(0, 80));
        const textoOk  = esc(mensaje.slice(0, 4000));
        if (!process.env.FEEDBACK_EMAIL) return res.status(503).json({ error: 'Comentarios no disponibles ahora mismo' });   // correo de destino en .env
        try {
            await axios.post('https://api.resend.com/emails', {
                from: 'MeteoChiclana <onboarding@resend.dev>', to: [process.env.FEEDBACK_EMAIL],
                subject: `[MeteoChiclana] ${tipoOk} de ${String(nombre || 'Anónimo').slice(0, 80).replace(/[\r\n]/g, ' ')}`,
                html: `<h2>${tipoOk}</h2><p><b>De:</b> ${nombreOk}</p><p><b>IP:</b> ${esc(ipCliente(req))}</p><hr/><p style="white-space:pre-wrap">${textoOk}</p>`
            }, { headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' } });
            res.json({ ok: true });
        } catch(e) { res.json({ ok: false, error: 'No se pudo enviar' }); }
    });

    // Stats del oráculo (quota)
    app.get('/stats-oraculo', async (req, res) => {
        const sessionId = getSessionId(req);
        try {
            const total = await consultasHoy(sessionId);
            res.json({ restantes_ip: Math.max(0, LIMITE_DIARIO_IP - total), limite_ip: LIMITE_DIARIO_IP, usadas: total });
        } catch(e) { res.json({ restantes_ip: LIMITE_DIARIO_IP, limite_ip: LIMITE_DIARIO_IP, usadas: 0 }); }
    });
}

module.exports = { registerRoutes };