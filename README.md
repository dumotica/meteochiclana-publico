# MeteoChiclana — dumotica.com

Estación meteorológica web con datos en tiempo real de una **Davis Vantage** (WeatherLink Live) instalada en Chiclana de la Frontera (Pago del Humo, 29 m s.n.m.):

- Sensores en vivo con tendencias.
- **"El Oráculo"**: chat IA (Claude Haiku 5.5) que consulta el histórico y la previsión.
- Previsión a 16 días, calidad del aire y polen.
- Barra de alertas y datos curiosos.
- Avisos por Pushover.

Comparte servidor y base de datos MariaDB con otros proyectos domésticos.

## Documentación

| Documento | Contenido |
|---|---|
| [docs/DATOS.md](docs/DATOS.md) | Estación Davis, conversiones, tablas, columnas y reglas SQL |
| [docs/ORACULO.md](docs/ORACULO.md) | El chat IA: flujo, contexto, herramientas, protecciones, reglas y pruebas |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | Historial de cambios |

## De un vistazo

| | |
|---|---|
| Procesos (PM2) | `meteo` (`server.js`, puerto **3000**) y `grabador` (`grabador.js`, Davis → MariaDB cada minuto) |
| Base de datos | MariaDB: tablas `registros` (una fila por minuto) y `resumen_diario` (una por día); credenciales en `.env` |
| Acceso público | `https://dumotica.com` vía Cloudflare Tunnel |
| Configuración | copia `.env.example` a `.env` y rellénalo |

## Estructura

```
meteochiclana/
├── server.js              Punto de entrada: registra módulos e inyecta la "semilla" Davis en index.html
├── grabador.js            Davis → tabla registros, cada minuto (proceso PM2 aparte)
├── index.html             Frontend principal (HTML/CSS/JS en un solo fichero)
├── system_prompt.txt      Instrucciones del Oráculo
├── sw.js                  Service worker (caché 'meteo-v3')
├── modules/
│   ├── config.js          Express, lista blanca de estáticos, pool MariaDB, constantes
│   ├── helpers.js         estructurarDatosPantalla() — convierte la respuesta Davis para la web
│   ├── meteo.js           Previsión, tiempo real, tendencias, alertas, datos curiosos, aire/polen
│   ├── notificaciones.js  Pushover: resumen matutino y lluvia inminente
│   ├── chat.js            El Oráculo
│   ├── resumen_diario.js  Un día por fila + /anio-hidrologico
│   ├── aemet.js           Avisos oficiales de AEMET (litoral gaditano)
│   ├── playa.js           Playa La Barrosa: olas, agua y mareas (Open-Meteo Marine)
│   ├── graficas.js        /serie y /rosa (gráficas de las tarjetas y rosa de los vientos)
│   └── energia.js         Lectura del Cerbo GX por Modbus (la usa otro proyecto; no se carga aquí)
├── tools/
│   ├── test_oraculo.js          Batería básica (15 preguntas)
│   └── test_oraculo_dificil.js  Batería difícil (24 preguntas)
├── public/                Iconos y manifest de la PWA
├── docs/                  Documentación
└── restaurartotal.py     Importación antigua de CSV de la Davis
```

## Endpoints

| Ruta | Módulo | Descripción |
|---|---|---|
| `GET /` | server.js | `index.html` con `window.__DAVIS_SEED__` inyectado (datos Davis con menos de 30 s) |
| `GET /tiempo-real` | meteo | Davis en vivo + `tend_pres`. Si la Davis no responde, sirve el último dato bueno |
| `GET /tendencias` | meteo | Variación 1 h/3 h/30 min de temperatura, humedad, presión, viento y radiación |
| `GET /tendencia-extendida` | meteo | Presión a 1/3/6/12 h, mínimo de 12 h, humedad y temperatura, más interpretación |
| `GET /pronostico` | meteo | Open-Meteo 16 días (horario y diario), caché de 30 min |
| `GET /alertas-data` | meteo | Lluvia de la última hora, tendencia de presión, días de calor, mínima prevista esta noche |
| `GET /datos-curiosos` | meteo | Récords del día, comparativa con ayer, lluvia del mes, presión histórica |
| `GET /aire` | meteo | Calidad del aire y polen (Open-Meteo), caché de 15 min |
| `POST /preguntar` | chat | Oráculo: `{ pregunta, fresh }` → `{ respuesta, debug }` |
| `GET /stats-oraculo` | chat | Consultas usadas hoy por la IP (límite 50/día, se aplica en `/preguntar`) |
| `POST /feedback` | chat | Comentarios por email (Resend) |
| `GET /resumen-matutino` | notificaciones | Envía el resumen por Pushover a mano (**solo interno**) |
| `GET /test-lluvia` | notificaciones | Prueba el aviso de lluvia inminente (**solo interno**) |

Solo se sirven como estáticos las páginas `.html` de la raíz, las imágenes, `public/`, `manifest.json` y `sw.js` (lista blanca en `modules/config.js`). El código, `.env` y las copias de la base de datos **no se sirven**.

"Solo interno" = desde el propio servidor o la LAN, sin pasar por Cloudflare. Desde internet responde `403`. La IP del visitante se toma de `CF-Connecting-IP` (no falsificable), no de `X-Forwarded-For` (ver `modules/helpers.js`).

## Variables de entorno (`.env`, nunca en git)

Ver `.env.example`. Obligatorias: `DB_HOST`, `DB_USER`, `DB_PASS`, `DB_NAME`, `DAVIS_URL`, `ANTHROPIC_API_KEY`.
Oráculo con usuario de solo lectura: `ORACULO_DB_USER`, `ORACULO_DB_PASS` (sin ellas, el Oráculo no consulta la base de datos).
Opcionales: `RESEND_KEY` y `FEEDBACK_EMAIL` (comentarios por correo), `PUSHOVER_TOKEN`, `PUSHOVER_USER`, `PUSHOVER_HORA`, `AEMET_TAR` (paquete de avisos de AEMET), `CERBO_IP`, `CERBO_PORT`, `VRM_TOKEN`, `VRM_INSTALLATION_ID`.

## Servicios externos

Open-Meteo (previsión y aire, sin clave), Anthropic (Oráculo), Resend (feedback), Pushover (avisos), Cloudflare Tunnel (acceso público).
