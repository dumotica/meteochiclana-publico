# MeteoChiclana — Datos y sensores

## Estación Davis (WeatherLink Live)

URL local: `DAVIS_URL` en `.env` (`http://<ip-de-la-WeatherLink-Live>/v1/current_conditions`). Se lee cada minuto desde **diciembre de 2022**.

| `data_structure_type` | lsid actual | Sensor | Campos que se usan |
|---|---|---|---|
| 1 | 566693 | ISS exterior | `temp`, `hum`, `thw_index`, `thsw_index`, `wind_*`, `rainfall_daily`, `rain_rate_last`, `solar_rad`, `uv_index` |
| 3 | 566683 | Barómetro | `bar_sea_level` |
| 4 | **566684** | Consola interior | `temp_in`, `hum_in` |

⚠️ **Los `lsid` pueden cambiar** (el interior pasó de 566688 a 566684 y la web mostró `--` sin avisar). Por eso **todo el código busca los sensores por `data_structure_type`** (1 exterior, 3 barómetro, 4 interior), también `grabador.js`.

### Conversiones

| Magnitud | La Davis da | Se guarda/muestra | Conversión |
|---|---|---|---|
| Temperatura | °F | °C | `(F − 32) × 5/9` |
| Presión | inHg (a nivel del mar) | hPa | `× 33.8639` |
| Viento | mph (enteras) | km/h | `× 1.609` → escalones de ~1,6 km/h |
| Dirección | grados | Abreviatura de 16 rumbos (N, NNE, NE, ENE, E…) | `round(grados / 22.5) % 16` |
| Lluvia acumulada | vuelcos del cazo | mm | `× 0.254` (cazo de 0,01") |
| Intensidad de lluvia | **vuelcos/hora** | **se guarda sin convertir** | mm/h = `× 0.254` |

La web (`helpers.js`) muestra la dirección con 8 nombres en castellano (Norte, Noreste…). En la base de datos son abreviaturas de 16 rumbos en inglés (W = Oeste, SW = Suroeste).

## Cómo graba `grabador.js`

- Una fila por minuto con `INSERT … ON DUPLICATE KEY UPDATE`.
- **Lluvia:** la Davis da el acumulado del día. El grabador guarda la **diferencia con el minuto anterior** (`lluvia` = mm caídos en ese minuto).
  - Diferencia negativa (la Davis reinicia el acumulado a medianoche): se guarda 0 y se resincroniza.
  - El cambio de día se calcula en hora de Madrid (antes en UTC, y se perdía un minuto a la 1:00 o las 2:00).
  - Más de 10 mm en un minuto se descarta como pico imposible.
  - Al arrancar el proceso, el primer minuto guarda 0.
- **Radiación:** un 0 entre las 10:00 y las 19:00 se guarda como `NULL` (es un fallo del sensor, no la noche).
- `sensacion_termica` usa `thsw_index` (incluye sol y viento). La web muestra `thw_index` (sin sol), así que pueden diferir a pleno sol.
- **No escribe** la columna `et` (evapotranspiración): solo tiene datos de importaciones antiguas.

## Tabla `registros` (meteo_pascual)

Una fila por minuto.

| Columna | Unidad / significado |
|---|---|
| `fecha` (DATE), `hora` (TIME), `fecha_hora` (DATETIME) | Hora local de Madrid |
| `temp_out`, `temp_in` | °C |
| `temp_out_max`, `temp_out_min` | °C (`temp_hi`/`temp_lo` de la Davis; si no vienen, igual a `temp_out`) |
| `sensacion_termica` | °C (THSW) |
| `hum_out`, `hum_in` | % |
| `presion` | hPa |
| `viento_avg` | km/h, viento del momento |
| `viento_racha` | km/h, racha máxima de los últimos 10 min |
| `viento_dir`, `viento_racha_dir` | Abreviatura de 16 rumbos. En calma la Davis da **N** |
| `lluvia` | **mm caídos en ese minuto** |
| `lluvia_intensidad` | **Vuelcos/hora** (no mm/h) |
| `radiacion_solar` | W/m² instantáneo (`NULL` si fallo diurno) |
| `solar_max` | W/m², el mismo valor instantáneo (0 en vez de `NULL`) |
| `uv_index` | Índice UV |
| `et` | Evapotranspiración. **No se graba** |

### Reglas SQL (todas salen de errores reales)

- **Lluvia total:** `SUM(lluvia)`. Nunca `MAX(lluvia)`.
- **Rangos de fechas:** `fecha >= '2025-11-01' AND fecha < '2025-12-01'`. No usar `MONTH()` suelto.
- **Contar días:** `COUNT(DISTINCT fecha)`, nunca `fecha_hora`.
- **Días según la mínima o máxima diaria:** agrupar y filtrar con `HAVING`.
  ```sql
  -- Noches tropicales (mínima del día >= 20 °C)
  SELECT COUNT(*) FROM (SELECT fecha, MIN(temp_out) m FROM registros
    WHERE fecha >= '2025-01-01' AND fecha < '2026-01-01' GROUP BY fecha HAVING m >= 20) t;
  ```
  Helada: `HAVING MIN(temp_out) <= 0`. Día de calor: `HAVING MAX(temp_out) >= 35`. Con `WHERE temp_out >= 20` se cuentan días con un solo minuto caluroso (daba 243 noches tropicales en vez de 82).
- **Valor extremo junto a otra columna** (su hora o dirección): `ORDER BY col DESC LIMIT 1`.
  ```sql
  SELECT fecha_hora, viento_racha, viento_racha_dir FROM registros
  WHERE fecha >= '2026-10-01' AND fecha < '2026-11-01' ORDER BY viento_racha DESC LIMIT 1;
  ```
  `SELECT MAX(viento_racha), viento_racha_dir … GROUP BY …` devuelve la dirección de **otra fila**.
- **Dirección dominante:** excluir calmas con `WHERE viento_avg > 0` (si no, gana N).
- **Intensidad en mm/h:** `ROUND(MAX(lluvia_intensidad) * 0.254, 1)`. Escala AEMET: débil ≤ 2, moderada 2-15, fuerte 15-30, muy fuerte 30-60, torrencial > 60 mm/h.
- **Horas de sol:** `SUM(radiacion_solar > 100) / 60`.
- **Fechas y zona horaria:** el pool usa `dateStrings: true`. Sin eso, las fechas salen desplazadas 1-2 h al convertirse a JSON.

### Limitación física del pluviómetro

Con viento fuerte y lluvia horizontal el embudo capta mucho menos de lo que cae. Caso real: ~30 mm (medidos por la subida de 3 cm de la piscina de 18 m²) frente a 2,5 mm registrados.

## Otras tablas

| Tabla | Quién escribe | Contenido |
|---|---|---|
| `registros_aire` | `meteo.js`, cada 15 min | `aqi`, `pm25`, `pm10`, `o3`, `no2`, `so2`, `co`, `polen_gramineas`, `polen_olivo`, `polen_abedul`, `polen_aliso`, `polen_artemisa`, `polen_ambrosia` (Open-Meteo, modelo, no sensor propio) |
| `chat_historial` | `chat.js` | `session_id` (`ip_<IP>`), `role`, `texto`, `created_at`. Se usan 24 h de contexto y se borra lo de más de 7 días |

`meteo_pascual` la comparten también otros proyectos del mismo servidor (tablas propias de cada uno). No renombrar tablas ni columnas sin revisar quién las usa.
