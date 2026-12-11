'use strict';
// ── Estructurar datos de la estación Davis ────────────────────────────────────
function estructurarDatosPantalla(c, sExt = {}, sBar = {}, sIn = {}) {
    const toC  = (f) => (f !== undefined && f !== null) ? ((f - 32) * 5/9).toFixed(1) : '--';
    const dirs = ['Norte','Noreste','Este','Sureste','Sur','Suroeste','Oeste','Noroeste'];
    return {
        temp:   sExt.temp  !== undefined ? toC(sExt.temp)  : '--',
        sens:   sExt.thw_index !== undefined ? toC(sExt.thw_index) : '--',
        hum:    sExt.hum   || '--',
        pres:   sBar.bar_sea_level ? (sBar.bar_sea_level * 33.8639).toFixed(1) : '--',
        v_avg:  sExt.wind_speed_last ? (sExt.wind_speed_last * 1.609).toFixed(1) : '0.0',
        v_dir:  sExt.wind_dir_last != null ? dirs[Math.round(sExt.wind_dir_last / 45) % 8] : '--',
        lluvia: Math.round((sExt.rainfall_daily || 0) * 0.254 * 10) / 10,
        lluvia_rate: Math.round((sExt.rain_rate_last || 0) * 0.254 * 10) / 10,
        solar:  sExt.solar_rad || 0,
        uv:     sExt.uv_index || 0,
        temp_in: (sIn?.temp_in ?? sIn?.temp) !== undefined ? toC(sIn.temp_in ?? sIn.temp) : '--',
        hum_in: sIn?.hum_in ?? sIn?.hum ?? '--',
        v_racha:sExt.wind_speed_hi_last_10_min ? (sExt.wind_speed_hi_last_10_min * 1.609).toFixed(1) : '0.0',
    };
}

// ── Interpretar tendencia de presión ─────────────────────────────────────────
// delta en hPa en las últimas 3 horas
function interpretarTendenciaPresion(deltaHpa) {
    if (deltaHpa === null || deltaHpa === undefined) return 'desconocida';
    if (deltaHpa <= -3)   return 'bajando rápido — lluvia probable en pocas horas';
    if (deltaHpa <= -1.5) return 'bajando — posible lluvia o empeoramiento';
    if (deltaHpa <= -0.5) return 'bajando lentamente — ligero deterioro posible';
    if (deltaHpa <   0.5) return 'estable — tiempo sin cambios bruscos';
    if (deltaHpa <   1.5) return 'subiendo lentamente — ligera mejora posible';
    if (deltaHpa <   3)   return 'subiendo — mejora del tiempo';
    return 'subiendo rápido — mejora clara';
}

// ── Mapeo nombres IA → columnas DB ───────────────────────────────────────────
const MAPEO_SENSORES_DB = {
    viento: 'viento_racha', racha: 'viento_racha', viento_med: 'viento_avg',
    viento_dir: 'viento_dir', racha_dir: 'viento_racha_dir',
    temp: 'temp_out', temp_in: 'temp_in',
    temp_max: 'temp_out_max', temp_min: 'temp_out_min',
    hum: 'hum_out', hum_in: 'hum_in',
    lluvia: 'lluvia', presion: 'presion',
    solar: 'radiacion_solar', solar_max: 'solar_max',
    uv: 'uv_index', et: 'et', v_dir: 'viento_dir',
};

// ── Conversión uint16 → int16 (Modbus) ───────────────────────────────────────
function toInt16(val) {
    return val > 32767 ? val - 65536 : val;
}

// ── IP real del visitante y peticiones internas ──────────────────────────────
// El trafico publico llega por cloudflared desde 127.0.0.1 con la cabecera CF-Connecting-IP (no falsificable
// a traves de Cloudflare). X-Forwarded-For SI lo puede inventar el cliente: solo se usa si no hay CF.
function ipCliente(req) {
    return req.headers['cf-connecting-ip']
        || req.headers['x-forwarded-for']?.split(',').pop()?.trim()
        || req.socket?.remoteAddress || 'unknown';
}
// Interna = desde el propio servidor o la LAN, sin pasar por Cloudflare (pruebas, curl, cron).
function esInterna(req) {
    if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false;
    const ip = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    return ip === '::1' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

module.exports = { estructurarDatosPantalla, interpretarTendenciaPresion, MAPEO_SENSORES_DB, toInt16, ipCliente, esInterna };
