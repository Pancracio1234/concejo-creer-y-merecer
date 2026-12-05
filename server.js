const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let GoogleGenAI = null;
try {
    ({ GoogleGenAI } = require('@google/genai'));
} catch (e) {
    console.warn('⚠️ Paquete @google/genai no instalado; se usará cliente HTTP nativo de Gemini.');
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '150mb' }));
app.use(express.urlencoded({ extended: true, limit: '150mb' }));

app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
});

app.use(express.static(path.join(__dirname, 'public')));

// =====================================================================
// CONEXIÓN A POSTGRESQL (NEON / RENDER) CON POOL OPTIMIZADO
// =====================================================================
if (!process.env.DATABASE_URL) {
    console.warn('⚠️ Variable de entorno DATABASE_URL no definida.');
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost') && !process.env.DATABASE_URL.includes('127.0.0.1')
        ? { rejectUnauthorized: false }
        : false,
    max: 15,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000
});

pool.on('error', (err) => {
    console.error('❌ Error inesperado en el pool de PostgreSQL:', err.message);
});

const ai = ((process.env.GEMINI_API_KEY || '').trim() && GoogleGenAI)
    ? new GoogleGenAI({ apiKey: (process.env.GEMINI_API_KEY || '').trim() })
    : null;

async function llamarModeloGemini({ apiKey, modelo, contents, systemInstruction, temperature }) {
    if (ai) {
        const response = await ai.models.generateContent({
            model: modelo,
            contents,
            config: {
                ...(systemInstruction ? { systemInstruction } : {}),
                temperature
            }
        });
        return response.text || '';
    }

    const parts = Array.isArray(contents)
        ? contents.map((item) => {
            if (typeof item === 'string') return { text: item };
            if (item && item.inlineData) {
                return {
                    inline_data: {
                        mime_type: item.inlineData.mimeType,
                        data: item.inlineData.data
                    }
                };
            }
            return { text: String(item) };
        })
        : [{ text: String(contents) }];

    const body = {
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature }
    };

    if (systemInstruction) {
        body.systemInstruction = { parts: [{ text: systemInstruction }] };
    }

    const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelo)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        }
    );

    const data = await res.json();
    if (!res.ok) {
        const err = new Error(data.error?.message || `Error HTTP Gemini ${res.status}`);
        err.status = res.status;
        throw err;
    }

    return data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
}

async function consultarGemini({ contents, systemInstruction, temperature = 0.25 }) {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
        throw new Error('Falta GEMINI_API_KEY en las variables de entorno.');
    }

    const modeloPrincipal = (process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite').trim();
    const candidatos = Array.from(new Set([
        modeloPrincipal,
        'gemini-2.5-flash-lite',
        'gemini-2.5-flash'
    ]));

    let ultimoError = null;
    for (const modelo of candidatos) {
        try {
            return await llamarModeloGemini({
                apiKey,
                modelo,
                contents,
                systemInstruction,
                temperature
            });
        } catch (err) {
            ultimoError = err;
            const msg = String(err?.message || '').toLowerCase();
            const esNoDisponible = err?.status === 404 || msg.includes('not found') || msg.includes('no longer available');
            if (!esNoDisponible) {
                throw err;
            }
        }
    }

    throw ultimoError || new Error('No se encontró un modelo de Gemini disponible.');
}

function parsearJsonSeguro(texto) {
    const limpio = (texto || '')
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    try {
        return JSON.parse(limpio);
    } catch (_) {
        const inicio = limpio.indexOf('{');
        const fin = limpio.lastIndexOf('}');
        if (inicio !== -1 && fin !== -1 && fin > inicio) {
            try {
                return JSON.parse(limpio.slice(inicio, fin + 1));
            } catch (__) {
                return null;
            }
        }
        return null;
    }
}

const CLAVE_ADMIN = process.env.ADMIN_PASSWORD || 'Concejo2026)';
const CLAVE_CONCEJAL = process.env.CONCEJAL_PASSWORD || 'CreerYMerecer2026';

const TTL_SESION_MS = 12 * 60 * 60 * 1000; // 12 horas
const sesionesActivas = new Map(); // token -> { rol, usuario, expiresAt }
const sesionPorConcejal = new Map(); // id_integrante -> token

const solicitudesEnProceso = new Set();
const cierresEnProceso = new Set();

let cacheConfigVisual = null;
let tablaMocionesVerificada = false;

const clientesSSE = new Set();

function emitirEventoTiempoReal(tipo, extra = {}) {
    const payload = JSON.stringify({ tipo, timestamp: Date.now(), ...extra });
    clientesSSE.forEach((res) => {
        try {
            res.write(`data: ${payload}\n\n`);
        } catch (e) {
            clientesSSE.delete(res);
        }
    });
}

function normalizar(texto) {
    return (texto || '')
        .toString()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
}

function parseEnteroPositivo(valor) {
    if (valor === null || valor === undefined || valor === '') return null;
    const num = parseInt(String(valor).trim(), 10);
    return Number.isInteger(num) && num > 0 ? num : null;
}

function obtenerSesionValida(token) {
    if (!token || typeof token !== 'string') return null;
    const sesion = sesionesActivas.get(token);
    if (!sesion) return null;
    if (sesion.expiresAt && Date.now() > sesion.expiresAt) {
        sesionesActivas.delete(token);
        if (sesion.rol === 'concejal' && sesion.usuario?.id_integrante) {
            if (sesionPorConcejal.get(sesion.usuario.id_integrante) === token) {
                sesionPorConcejal.delete(sesion.usuario.id_integrante);
            }
        }
        return null;
    }
    return sesion;
}

function limpiarSesionConcejalEnMemoria(idIntegrante) {
    const idNum = parseEnteroPositivo(idIntegrante);
    if (!idNum) return;
    const tokenAnterior = sesionPorConcejal.get(idNum);
    if (tokenAnterior) {
        sesionesActivas.delete(tokenAnterior);
        sesionPorConcejal.delete(idNum);
    }
}

function extraerArchivoDesdeBody(body = {}) {
    const nombre = (body.archivo_nombre || body.nombre_archivo || body.fileName || '').toString().trim() || null;
    const rawContenido = body.archivo_contenido ?? body.archivo_url ?? body.archivo_base64 ?? body.archivo ?? body.fileData ?? null;
    const contenido = (typeof rawContenido === 'string' && rawContenido.trim()) ? rawContenido.trim() : null;

    let tipo = (body.archivo_tipo || body.mime_type || body.tipo_archivo || body.fileType || '').toString().trim() || null;
    if (!tipo && contenido && contenido.startsWith('data:')) {
        const idxPuntoComa = contenido.indexOf(';');
        if (idxPuntoComa > 5) {
            tipo = contenido.substring(5, idxPuntoComa);
        }
    }

    const html = (typeof body.archivo_html === 'string' && body.archivo_html.trim()) ? body.archivo_html.trim() : null;

    return {
        archivo_nombre: nombre,
        archivo_tipo: tipo,
        archivo_contenido: contenido,
        archivo_html: html
    };
}

const CURULES_INICIALES = [
    ['Kaory Carrero', 1, 1, true],
    ['Jordan Santiago Mora Reina', 3, 1, false],
    ['Andrés Felipe Gómez', 1, 1, false],
    ['María Fernanda Rojas', 2, 2, false],
    ['Carlos Eduardo Díaz', 1, 2, false],
    ['Laura Valentina Ortiz', 3, 1, false],
    ['Juan Sebastián Méndez', 2, 1, false],
    ['Camila Andrea Torres', 1, 2, false],
    ['Daniel Esteban Vargas', 3, 2, false],
    ['Sofía Alejandra Ruiz', 2, 1, false],
    ['Santiago Andrés Castro', 1, 1, false],
    ['Valentina Morales', 3, 2, false],
    ['Nicolás David Herrera', 2, 2, false],
    ['Gabriela Martínez', 1, 1, false],
    ['Mateo Alejandro Silva', 3, 1, false],
    ['Isabella Ríos', 2, 2, false],
    ['Sebastián Ramírez', 1, 2, false],
    ['Mariana López', 3, 1, false],
    ['Alejandro Ospina', 2, 1, false],
    ['Paula Andrea Quintero', 1, 2, false],
    ['Cristian Camilo Navarro', 3, 2, false]
];

async function asegurarTablaMociones(clientOrPool = pool) {
    if (tablaMocionesVerificada) return;
    await clientOrPool.query(`
        CREATE TABLE IF NOT EXISTS mociones (
            id_mocion SERIAL PRIMARY KEY,
            id_sesion INT REFERENCES sesiones(id_sesion) ON DELETE CASCADE,
            id_integrante INT REFERENCES integrantes(id_integrante) ON DELETE CASCADE,
            id_admin INT,
            nombre_solicitante VARCHAR(180),
            cargo_solicitante VARCHAR(120),
            tipo_mocion VARCHAR(100) NOT NULL,
            estado VARCHAR(40) DEFAULT 'Activa',
            fecha_solicitud TIMESTAMPTZ DEFAULT NOW(),
            atendida_en TIMESTAMPTZ
        );
        ALTER TABLE mociones ALTER COLUMN id_integrante DROP NOT NULL;
        ALTER TABLE mociones ADD COLUMN IF NOT EXISTS id_admin INT;
        ALTER TABLE mociones ADD COLUMN IF NOT EXISTS nombre_solicitante VARCHAR(180);
        ALTER TABLE mociones ADD COLUMN IF NOT EXISTS cargo_solicitante VARCHAR(120);
        CREATE INDEX IF NOT EXISTS idx_mociones_sesion ON mociones(id_sesion);
    `);
    tablaMocionesVerificada = true;
}

async function asegurarCurulesYAsistencias(clientOrPool = pool) {
    const activosRes = await clientOrPool.query('SELECT COUNT(*)::int AS total FROM integrantes WHERE COALESCE(activo, TRUE) = TRUE');
    if (activosRes.rows[0].total === 0) {
        const totalTodos = await clientOrPool.query('SELECT COUNT(*)::int AS total FROM integrantes');
        if (totalTodos.rows[0].total > 0) {
            await clientOrPool.query('UPDATE integrantes SET activo = TRUE');
        } else {
            for (const [nombre, ban, com, dir] of CURULES_INICIALES) {
                await clientOrPool.query(
                    `INSERT INTO integrantes (nombre_completo, id_bancada, id_comision, es_directiva, activo)
                     VALUES ($1, $2, $3, $4, TRUE)
                     ON CONFLICT DO NOTHING`,
                    [nombre, ban, com, dir]
                );
            }
        }
    }

    await clientOrPool.query(`
        INSERT INTO asistencias (id_sesion, id_integrante, estado)
        SELECT s.id_sesion, i.id_integrante, 'Ausente'
        FROM sesiones s
        CROSS JOIN integrantes i
        WHERE COALESCE(i.activo, TRUE) = TRUE
          AND (s.id_comision IS NULL OR s.id_comision = i.id_comision)
        ON CONFLICT (id_sesion, id_integrante) DO NOTHING
    `);
}

// =====================================================================
// INICIALIZACIÓN, MIGRACIONES BLINDADAS E ÍNDICES RÁPIDOS
// =====================================================================
async function inicializarBaseDatos() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS bancadas (
                id_bancada SERIAL PRIMARY KEY,
                nombre VARCHAR(100) UNIQUE NOT NULL
            );

            INSERT INTO bancadas (id_bancada, nombre) VALUES
                (1, 'Gobierno'),
                (2, 'Oposición'),
                (3, 'Independientes')
            ON CONFLICT (id_bancada) DO NOTHING;

            CREATE TABLE IF NOT EXISTS comisiones (
                id_comision SERIAL PRIMARY KEY,
                nombre VARCHAR(100) UNIQUE NOT NULL
            );

            INSERT INTO comisiones (id_comision, nombre) VALUES
                (1, 'Primera'),
                (2, 'Segunda')
            ON CONFLICT (id_comision) DO NOTHING;

            CREATE TABLE IF NOT EXISTS integrantes (
                id_integrante SERIAL PRIMARY KEY,
                nombre_completo VARCHAR(180) NOT NULL,
                id_bancada INT REFERENCES bancadas(id_bancada) DEFAULT 3,
                id_comision INT REFERENCES comisiones(id_comision) ON DELETE SET NULL,
                es_directiva BOOLEAN DEFAULT FALSE,
                activo BOOLEAN DEFAULT TRUE,
                token_sesion_activa TEXT,
                ultimo_acceso TIMESTAMPTZ,
                creado_en TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS sesiones (
                id_sesion SERIAL PRIMARY KEY,
                titulo VARCHAR(250) NOT NULL,
                tipo_sesion VARCHAR(100) DEFAULT 'Plenaria',
                id_comision INT REFERENCES comisiones(id_comision) ON DELETE SET NULL,
                estado VARCHAR(50) DEFAULT 'Activa',
                fecha_creacion TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS asistencias (
                id_asistencia SERIAL PRIMARY KEY,
                id_sesion INT REFERENCES sesiones(id_sesion) ON DELETE CASCADE,
                id_integrante INT REFERENCES integrantes(id_integrante) ON DELETE CASCADE,
                estado VARCHAR(40) DEFAULT 'Ausente',
                hora_registro TIMESTAMP DEFAULT NOW(),
                UNIQUE(id_sesion, id_integrante)
            );

            CREATE TABLE IF NOT EXISTS intervenciones (
                id_intervencion SERIAL PRIMARY KEY,
                id_sesion INT REFERENCES sesiones(id_sesion) ON DELETE CASCADE,
                id_integrante INT REFERENCES integrantes(id_integrante) ON DELETE CASCADE,
                orden_turno INT NOT NULL,
                tipo_intervencion VARCHAR(120) DEFAULT 'Ordinaria',
                motivo_detalle TEXT,
                tiempo_asignado_seg INT DEFAULT 180,
                tiempo_usado_seg INT DEFAULT 0,
                estado VARCHAR(50) DEFAULT 'Pendiente',
                creado_en TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS mociones (
                id_mocion SERIAL PRIMARY KEY,
                id_sesion INT REFERENCES sesiones(id_sesion) ON DELETE CASCADE,
                id_integrante INT REFERENCES integrantes(id_integrante) ON DELETE CASCADE,
                id_admin INT,
                nombre_solicitante VARCHAR(180),
                cargo_solicitante VARCHAR(120),
                tipo_mocion VARCHAR(100) NOT NULL,
                estado VARCHAR(40) DEFAULT 'Activa',
                fecha_solicitud TIMESTAMPTZ DEFAULT NOW(),
                atendida_en TIMESTAMPTZ
            );

            CREATE TABLE IF NOT EXISTS proyectos (
                id_proyecto SERIAL PRIMARY KEY,
                codigo_radicado VARCHAR(80),
                titulo TEXT NOT NULL,
                descripcion TEXT,
                autor VARCHAR(180) DEFAULT 'Mesa Directiva',
                id_autor INT REFERENCES integrantes(id_integrante) ON DELETE SET NULL,
                id_comision_asignada INT REFERENCES comisiones(id_comision) ON DELETE SET NULL,
                tipo_documento VARCHAR(80) DEFAULT 'Proposición',
                estado VARCHAR(50) DEFAULT 'Radicado',
                visible_publico BOOLEAN DEFAULT TRUE,
                archivo_nombre VARCHAR(255),
                archivo_tipo VARCHAR(120),
                archivo_contenido TEXT,
                archivo_html TEXT,
                fecha_radicacion TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS votaciones (
                id_votacion SERIAL PRIMARY KEY,
                id_sesion INT REFERENCES sesiones(id_sesion) ON DELETE SET NULL,
                id_proyecto INT REFERENCES proyectos(id_proyecto) ON DELETE SET NULL,
                titulo TEXT NOT NULL,
                descripcion TEXT,
                ambito VARCHAR(80) DEFAULT 'Plenaria',
                duracion_seg INT DEFAULT 120,
                fecha_apertura TIMESTAMPTZ DEFAULT NOW(),
                fecha_cierre TIMESTAMPTZ,
                estado VARCHAR(40) DEFAULT 'Abierta',
                ronda_numero INT DEFAULT 1,
                resultado_final VARCHAR(80),
                mensaje_veredicto TEXT
            );

            CREATE TABLE IF NOT EXISTS votos (
                id_voto SERIAL PRIMARY KEY,
                id_votacion INT REFERENCES votaciones(id_votacion) ON DELETE CASCADE,
                id_integrante INT REFERENCES integrantes(id_integrante) ON DELETE CASCADE,
                opcion VARCHAR(30) NOT NULL,
                fecha_voto TIMESTAMP DEFAULT NOW(),
                UNIQUE(id_votacion, id_integrante)
            );

            CREATE TABLE IF NOT EXISTS configuracion_visual (
                id INT PRIMARY KEY DEFAULT 1,
                logo_base64 TEXT,
                marca_agua_visible BOOLEAN DEFAULT TRUE,
                marca_agua_estilo VARCHAR(40) DEFAULT 'oro',
                marca_agua_opacidad INT DEFAULT 13,
                marca_agua_tamano INT DEFAULT 560,
                actualizado_en TIMESTAMP DEFAULT NOW()
            );

            INSERT INTO configuracion_visual (id, marca_agua_visible, marca_agua_estilo, marca_agua_opacidad, marca_agua_tamano)
            VALUES (1, TRUE, 'oro', 13, 560)
            ON CONFLICT (id) DO NOTHING;
        `);

        tablaMocionesVerificada = true;

        const migraciones = [
            `ALTER TABLE integrantes ADD COLUMN IF NOT EXISTS token_sesion_activa TEXT`,
            `ALTER TABLE integrantes ADD COLUMN IF NOT EXISTS ultimo_acceso TIMESTAMPTZ`,
            `ALTER TABLE integrantes ADD COLUMN IF NOT EXISTS activo BOOLEAN DEFAULT TRUE`,
            `UPDATE integrantes SET token_sesion_activa = NULL`,
            `UPDATE integrantes SET activo = TRUE WHERE activo IS NULL`,
            `UPDATE integrantes SET nombre_completo = TRIM(REGEXP_REPLACE(nombre_completo, '\\s+', ' ', 'g'))`,
            `WITH canonicos AS (
                SELECT MIN(id_integrante) AS id_principal,
                       LOWER(TRIM(nombre_completo)) AS clave_nombre
                FROM integrantes
                GROUP BY LOWER(TRIM(nombre_completo))
            ),
            duplicados AS (
                SELECT i.id_integrante AS id_dup, c.id_principal
                FROM integrantes i
                JOIN canonicos c ON LOWER(TRIM(i.nombre_completo)) = c.clave_nombre
                WHERE i.id_integrante <> c.id_principal
            )
            UPDATE proyectos p
            SET id_autor = d.id_principal
            FROM duplicados d
            WHERE p.id_autor = d.id_dup`,
            `DELETE FROM integrantes a
             USING integrantes b
             WHERE a.id_integrante > b.id_integrante
               AND LOWER(TRIM(a.nombre_completo)) = LOWER(TRIM(b.nombre_completo))`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_unico_nombre_integrante ON integrantes (LOWER(TRIM(nombre_completo)))`,
            `DELETE FROM asistencias a
             USING asistencias b
             WHERE a.id_asistencia > b.id_asistencia
               AND a.id_sesion = b.id_sesion
               AND a.id_integrante = b.id_integrante`,
            `ALTER TABLE intervenciones ADD COLUMN IF NOT EXISTS motivo_detalle TEXT`,
            `ALTER TABLE intervenciones ALTER COLUMN tipo_intervencion TYPE VARCHAR(120)`,
            `ALTER TABLE intervenciones DROP CONSTRAINT IF EXISTS intervenciones_estado_check`,
            `ALTER TABLE intervenciones DROP CONSTRAINT IF EXISTS intervenciones_tipo_intervencion_check`,
            `ALTER TABLE intervenciones ADD CONSTRAINT intervenciones_estado_check
                CHECK (estado IN ('Pendiente', 'En Espera', 'En Curso', 'Finalizada', 'Cancelada'))`,
            `DELETE FROM intervenciones a
             USING intervenciones b
             WHERE a.id_intervencion > b.id_intervencion
               AND a.id_sesion = b.id_sesion
               AND a.id_integrante = b.id_integrante
               AND LOWER(COALESCE(a.estado, '')) NOT IN ('finalizada', 'cancelada')
               AND LOWER(COALESCE(b.estado, '')) NOT IN ('finalizada', 'cancelada')`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_unico_turno_pendiente
             ON intervenciones (id_sesion, id_integrante)
             WHERE estado IN ('Pendiente', 'En Espera', 'En Curso')`,
            `ALTER TABLE mociones ALTER COLUMN id_integrante DROP NOT NULL`,
            `ALTER TABLE mociones ADD COLUMN IF NOT EXISTS id_admin INT`,
            `ALTER TABLE mociones ADD COLUMN IF NOT EXISTS nombre_solicitante VARCHAR(180)`,
            `ALTER TABLE mociones ADD COLUMN IF NOT EXISTS cargo_solicitante VARCHAR(120)`,
            `ALTER TABLE proyectos ALTER COLUMN codigo_radicado DROP NOT NULL`,
            `ALTER TABLE proyectos ALTER COLUMN id_autor DROP NOT NULL`,
            `ALTER TABLE proyectos ADD COLUMN IF NOT EXISTS visible_publico BOOLEAN DEFAULT TRUE`,
            `UPDATE proyectos SET visible_publico = TRUE WHERE visible_publico IS NULL`,
            `ALTER TABLE proyectos ADD COLUMN IF NOT EXISTS archivo_nombre VARCHAR(255)`,
            `ALTER TABLE proyectos ADD COLUMN IF NOT EXISTS archivo_tipo VARCHAR(120)`,
            `ALTER TABLE proyectos ADD COLUMN IF NOT EXISTS archivo_contenido TEXT`,
            `ALTER TABLE proyectos ADD COLUMN IF NOT EXISTS archivo_html TEXT`,
            `ALTER TABLE proyectos ALTER COLUMN archivo_contenido TYPE TEXT`,
            `ALTER TABLE proyectos ALTER COLUMN archivo_html TYPE TEXT`,
            `ALTER TABLE proyectos ADD COLUMN IF NOT EXISTS tipo_documento VARCHAR(80) DEFAULT 'Proposición'`,
            `ALTER TABLE proyectos ADD COLUMN IF NOT EXISTS autor VARCHAR(180) DEFAULT 'Mesa Directiva'`,
            `DELETE FROM proyectos a
             USING proyectos b
             WHERE a.id_proyecto > b.id_proyecto
               AND LOWER(TRIM(COALESCE(a.codigo_radicado, ''))) = LOWER(TRIM(COALESCE(b.codigo_radicado, '')))
               AND LOWER(TRIM(a.titulo)) = LOWER(TRIM(b.titulo))`,
            `DELETE FROM votos a
             USING votos b
             WHERE a.id_voto > b.id_voto
               AND a.id_votacion = b.id_votacion
               AND a.id_integrante = b.id_integrante`,
            `ALTER TABLE votaciones ADD COLUMN IF NOT EXISTS ronda_numero INT DEFAULT 1`,
            `ALTER TABLE votaciones ADD COLUMN IF NOT EXISTS resultado_final VARCHAR(80)`,
            `ALTER TABLE votaciones ADD COLUMN IF NOT EXISTS mensaje_veredicto TEXT`,
            `ALTER TABLE votaciones ADD COLUMN IF NOT EXISTS duracion_seg INT DEFAULT 120`,
            `ALTER TABLE votaciones ADD COLUMN IF NOT EXISTS fecha_apertura TIMESTAMPTZ DEFAULT NOW()`,
            `ALTER TABLE configuracion_visual ADD COLUMN IF NOT EXISTS logo_base64 TEXT`,
            `ALTER TABLE configuracion_visual ADD COLUMN IF NOT EXISTS marca_agua_visible BOOLEAN DEFAULT TRUE`,
            `ALTER TABLE configuracion_visual ADD COLUMN IF NOT EXISTS marca_agua_estilo VARCHAR(40) DEFAULT 'oro'`,
            `ALTER TABLE configuracion_visual ADD COLUMN IF NOT EXISTS marca_agua_opacidad INT DEFAULT 13`,
            `ALTER TABLE configuracion_visual ADD COLUMN IF NOT EXISTS marca_agua_tamano INT DEFAULT 560`,
            `ALTER TABLE configuracion_visual ADD COLUMN IF NOT EXISTS actualizado_en TIMESTAMP DEFAULT NOW()`,
            `CREATE INDEX IF NOT EXISTS idx_asistencias_sesion ON asistencias(id_sesion)`,
            `CREATE INDEX IF NOT EXISTS idx_intervenciones_sesion ON intervenciones(id_sesion)`,
            `CREATE INDEX IF NOT EXISTS idx_mociones_sesion ON mociones(id_sesion)`,
            `CREATE INDEX IF NOT EXISTS idx_votos_votacion ON votos(id_votacion)`
        ];

        for (const sql of migraciones) {
            try {
                await client.query(sql);
            } catch (e) {
                console.warn('⚠️ Migración omitida:', e.message);
            }
        }

        await asegurarCurulesYAsistencias(client);

        const cfgRes = await client.query('SELECT * FROM configuracion_visual WHERE id = 1');
        if (cfgRes.rows.length > 0) {
            cacheConfigVisual = cfgRes.rows[0];
        }

        console.log('✅ Base de datos limpia, curules verificadas y tabla mociones lista.');
    } catch (err) {
        console.error('❌ Error al inicializar PostgreSQL:', err);
    } finally {
        client.release();
    }
}

// =====================================================================
// MIDDLEWARES DE AUTENTICACIÓN POR ROL
// =====================================================================
function verificarAdmin(req, res, next) {
    const token = req.headers['x-admin-token'];
    const sesion = obtenerSesionValida(token);
    if (!sesion || sesion.rol !== 'admin') {
        return res.status(401).json({ error: 'Acceso denegado. Se requiere sesión de Administrador.' });
    }
    req.admin = sesion.usuario;
    next();
}

function verificarConcejal(req, res, next) {
    const token = req.headers['x-concejal-token'];
    const sesion = obtenerSesionValida(token);
    if (!sesion || sesion.rol !== 'concejal') {
        return res.status(401).json({ error: 'Acceso denegado. Debe iniciar sesión como Honorable Concejal.' });
    }
    req.concejal = sesion.usuario;
    next();
}

function obtenerUsuarioOpcional(req) {
    const adminToken = req.headers['x-admin-token'];
    const sesionAdmin = obtenerSesionValida(adminToken);
    if (sesionAdmin) return sesionAdmin;

    const concejalToken = req.headers['x-concejal-token'];
    const sesionConcejal = obtenerSesionValida(concejalToken);
    if (sesionConcejal) return sesionConcejal;

    return null;
}

function verificarConcejalOAdmin(req, res, next) {
    const sesion = obtenerUsuarioOpcional(req);
    if (!sesion || (sesion.rol !== 'concejal' && sesion.rol !== 'admin')) {
        return res.status(401).json({ error: 'Acceso denegado. Debe iniciar sesión como Honorable Concejal o Administrador.' });
    }
    req.sesionActiva = sesion;
    next();
}

// =====================================================================
// 1. AUTENTICACIÓN ÚNICA (ADMIN Y CONCEJAL CON SESIÓN ÚNICA POR DISPOSITIVO)
// =====================================================================
app.post('/api/sesion/login', async (req, res) => {
    try {
        const { rol, primer_nombre, primer_apellido, nombre_admin, cargo_admin, password } = req.body || {};

        if (rol === 'admin') {
            if (!nombre_admin || !nombre_admin.trim()) {
                return res.status(400).json({ error: 'Debe ingresar su nombre completo.' });
            }
            if ((password || '').trim() !== CLAVE_ADMIN) {
                return res.status(401).json({ error: 'Clave institucional administrativa incorrecta.' });
            }

            const token = crypto.randomBytes(24).toString('hex');
            const usuario = {
                id_admin: null,
                nombre_admin: nombre_admin.trim(),
                cargo_admin: (cargo_admin || 'Secretaría General').trim()
            };

            try {
                const existeTablaAdmins = await pool.query(`
                    SELECT EXISTS (
                        SELECT 1 FROM information_schema.tables
                        WHERE table_schema = 'public' AND table_name = 'administradores_registro'
                    ) AS existe
                `);
                if (existeTablaAdmins.rows[0]?.existe) {
                    const regAdmin = await pool.query(
                        `INSERT INTO administradores_registro (nombre_admin, cargo_admin)
                         VALUES ($1, $2)
                         RETURNING id_admin`,
                        [usuario.nombre_admin, usuario.cargo_admin]
                    );
                    if (regAdmin.rows.length > 0) {
                        usuario.id_admin = regAdmin.rows[0].id_admin;
                    }
                }
            } catch (e) {
                console.warn('⚠️ Registro opcional de administrador omitido:', e.message);
            }

            sesionesActivas.set(token, { rol: 'admin', usuario, expiresAt: Date.now() + TTL_SESION_MS });
            return res.json({ rol: 'admin', token, usuario });
        }

        if (rol === 'concejal') {
            if (!primer_nombre || !primer_apellido || !password) {
                return res.status(400).json({ error: 'Ingrese primer nombre, primer apellido y contraseña.' });
            }
            if (password.trim() !== CLAVE_CONCEJAL && password.trim() !== CLAVE_ADMIN) {
                return res.status(401).json({ error: 'Contraseña de Honorable Concejal incorrecta.' });
            }

            await asegurarCurulesYAsistencias(pool);

            const result = await pool.query(`
                SELECT i.id_integrante, i.nombre_completo, i.id_bancada, i.id_comision, i.es_directiva,
                       i.token_sesion_activa,
                       COALESCE(b.nombre, 'Independientes') AS bancada,
                       COALESCE(b.nombre, 'Independientes') AS nombre_bancada,
                       COALESCE(c.nombre, 'Sin Comisión') AS comision,
                       COALESCE(c.nombre, 'Sin Comisión') AS nombre_comision
                FROM integrantes i
                LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
                LEFT JOIN comisiones c ON i.id_comision = c.id_comision
                WHERE COALESCE(i.activo, TRUE) = TRUE
                ORDER BY i.id_integrante ASC
            `);

            const nomBuscado = normalizar(primer_nombre);
            const apeBuscado = normalizar(primer_apellido);

            const encontrado = result.rows.find((row) => {
                const tokens = normalizar(row.nombre_completo).split(/\s+/);
                const coincideNombre = tokens[0] === nomBuscado || tokens.includes(nomBuscado);
                const coincideApellido = tokens.includes(apeBuscado) && apeBuscado !== nomBuscado;
                return coincideNombre && coincideApellido;
            });

            if (!encontrado) {
                return res.status(404).json({
                    error: `No se encontró ninguna curul acreditada para "${primer_nombre.trim()} ${primer_apellido.trim()}". Verifique con Secretaría General.`
                });
            }

            const tokenEnMemoria = sesionPorConcejal.get(encontrado.id_integrante);
            const tieneSesionEnMemoria = tokenEnMemoria && Boolean(obtenerSesionValida(tokenEnMemoria));

            if (tieneSesionEnMemoria) {
                return res.status(409).json({
                    error: `El H.C. ${encontrado.nombre_completo} ya tiene una sesión activa en otro dispositivo. Cierre sesión allá o solicite a Administración liberar la curul.`
                });
            }

            const token = crypto.randomBytes(24).toString('hex');
            const usuario = {
                id_integrante: encontrado.id_integrante,
                nombre_completo: encontrado.nombre_completo,
                id_bancada: encontrado.id_bancada,
                id_comision: encontrado.id_comision,
                es_directiva: encontrado.es_directiva,
                bancada: encontrado.bancada,
                nombre_bancada: encontrado.nombre_bancada,
                comision: encontrado.comision,
                nombre_comision: encontrado.nombre_comision
            };

            await pool.query(
                'UPDATE integrantes SET token_sesion_activa = $1, ultimo_acceso = NOW() WHERE id_integrante = $2',
                [token, encontrado.id_integrante]
            );

            sesionesActivas.set(token, { rol: 'concejal', usuario, expiresAt: Date.now() + TTL_SESION_MS });
            sesionPorConcejal.set(encontrado.id_integrante, token);

            return res.json({ rol: 'concejal', token, usuario });
        }

        return res.status(400).json({ error: 'Rol de acceso no válido.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/sesion/verificar', async (req, res) => {
    try {
        const sesion = obtenerUsuarioOpcional(req);
        if (sesion) {
            return res.json({ rol: sesion.rol, usuario: sesion.usuario });
        }

        const concejalToken = req.headers['x-concejal-token'];
        if (concejalToken) {
            const dbRes = await pool.query(`
                SELECT i.id_integrante, i.nombre_completo, i.id_bancada, i.id_comision, i.es_directiva,
                       COALESCE(b.nombre, 'Independientes') AS bancada,
                       COALESCE(b.nombre, 'Independientes') AS nombre_bancada,
                       COALESCE(c.nombre, 'Sin Comisión') AS comision,
                       COALESCE(c.nombre, 'Sin Comisión') AS nombre_comision
                FROM integrantes i
                LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
                LEFT JOIN comisiones c ON i.id_comision = c.id_comision
                WHERE i.token_sesion_activa = $1 AND COALESCE(i.activo, TRUE) = TRUE
                LIMIT 1
            `, [concejalToken]);

            if (dbRes.rows.length > 0) {
                const usuario = dbRes.rows[0];
                sesionesActivas.set(concejalToken, { rol: 'concejal', usuario, expiresAt: Date.now() + TTL_SESION_MS });
                sesionPorConcejal.set(usuario.id_integrante, concejalToken);
                return res.json({ rol: 'concejal', usuario });
            }
        }

        return res.status(401).json({ error: 'Sesión no válida o expirada.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/sesion/salir', async (req, res) => {
    try {
        const adminToken = req.headers['x-admin-token'];
        const concejalToken = req.headers['x-concejal-token'];

        if (adminToken) {
            sesionesActivas.delete(adminToken);
        }

        if (concejalToken) {
            const sesion = sesionesActivas.get(concejalToken);
            sesionesActivas.delete(concejalToken);
            if (sesion && sesion.rol === 'concejal' && sesion.usuario?.id_integrante) {
                const idInt = sesion.usuario.id_integrante;
                if (sesionPorConcejal.get(idInt) === concejalToken) {
                    sesionPorConcejal.delete(idInt);
                }
                await pool.query(
                    'UPDATE integrantes SET token_sesion_activa = NULL WHERE id_integrante = $1 AND token_sesion_activa = $2',
                    [idInt, concejalToken]
                );
            } else {
                await pool.query(
                    'UPDATE integrantes SET token_sesion_activa = NULL WHERE token_sesion_activa = $1',
                    [concejalToken]
                );
            }
        }

        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/liberar-sesion/:id_integrante', verificarAdmin, async (req, res) => {
    try {
        const idInt = parseEnteroPositivo(req.params.id_integrante);
        if (!idInt) {
            return res.status(400).json({ error: 'ID de concejal no válido.' });
        }
        limpiarSesionConcejalEnMemoria(idInt);
        await pool.query('UPDATE integrantes SET token_sesion_activa = NULL WHERE id_integrante = $1', [idInt]);
        res.json({ ok: true, mensaje: 'Sesión liberada correctamente.' });
        emitirEventoTiempoReal('integrantes');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/sembrar-curules', verificarAdmin, async (req, res) => {
    try {
        for (const [nombre, ban, com, dir] of CURULES_INICIALES) {
            await pool.query(
                `INSERT INTO integrantes (nombre_completo, id_bancada, id_comision, es_directiva, activo)
                 VALUES ($1, $2, $3, $4, TRUE)
                 ON CONFLICT DO NOTHING`,
                [nombre, ban, com, dir]
            );
        }
        await asegurarCurulesYAsistencias(pool);
        emitirEventoTiempoReal('integrantes');
        emitirEventoTiempoReal('asistencias');
        res.json({ ok: true, mensaje: 'Curules cargadas correctamente.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =====================================================================
// 2. CANAL DE EVENTOS EN TIEMPO REAL (SSE) Y CONFIGURACIÓN VISUAL
// =====================================================================
app.get('/api/eventos', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
    }

    res.write(`data: ${JSON.stringify({ tipo: 'conectado' })}\n\n`);
    clientesSSE.add(res);

    const keepAlive = setInterval(() => {
        try {
            res.write(': ping\n\n');
        } catch (e) {
            clearInterval(keepAlive);
            clientesSSE.delete(res);
        }
    }, 20000);

    req.on('close', () => {
        clearInterval(keepAlive);
        clientesSSE.delete(res);
    });
});

app.get('/api/configuracion-visual', async (req, res) => {
    try {
        if (cacheConfigVisual && cacheConfigVisual.logo_base64) {
            return res.json(cacheConfigVisual);
        }

        await pool.query(`
            INSERT INTO configuracion_visual (id, marca_agua_visible, marca_agua_estilo, marca_agua_opacidad, marca_agua_tamano)
            VALUES (1, TRUE, 'oro', 13, 560)
            ON CONFLICT (id) DO NOTHING
        `);
        const result = await pool.query('SELECT * FROM configuracion_visual WHERE id = 1');
        cacheConfigVisual = result.rows[0] || {
            id: 1,
            logo_base64: null,
            marca_agua_visible: true,
            marca_agua_estilo: 'oro',
            marca_agua_opacidad: 13,
            marca_agua_tamano: 560
        };
        res.json(cacheConfigVisual);
    } catch (err) {
        console.error('Error leyendo configuracion_visual:', err);
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/configuracion-visual', verificarAdmin, async (req, res) => {
    try {
        const {
            logo_base64,
            marca_agua_visible,
            marca_agua_estilo,
            marca_agua_opacidad,
            marca_agua_tamano
        } = req.body || {};

        await pool.query(`
            INSERT INTO configuracion_visual (id, marca_agua_visible, marca_agua_estilo, marca_agua_opacidad, marca_agua_tamano)
            VALUES (1, TRUE, 'oro', 13, 560)
            ON CONFLICT (id) DO NOTHING
        `);

        const actualRes = await pool.query('SELECT * FROM configuracion_visual WHERE id = 1');
        const actual = actualRes.rows[0] || {};

        const tieneLogoNuevo = typeof logo_base64 === 'string' && logo_base64.trim().startsWith('data:image');
        const nuevoLogo = tieneLogoNuevo ? logo_base64.trim() : (actual.logo_base64 || null);

        const nuevaVis = marca_agua_visible !== undefined
            ? Boolean(marca_agua_visible)
            : (actual.marca_agua_visible !== null ? Boolean(actual.marca_agua_visible) : true);
        const nuevoEstilo = marca_agua_estilo !== undefined
            ? String(marca_agua_estilo).trim()
            : (actual.marca_agua_estilo || 'oro');
        const opacidadParsed = marca_agua_opacidad !== undefined
            ? parseInt(marca_agua_opacidad, 10)
            : (actual.marca_agua_opacidad ?? 13);
        const nuevaOpac = Number.isFinite(opacidadParsed) ? Math.max(0, Math.min(100, opacidadParsed)) : 13;

        const tamanoParsed = marca_agua_tamano !== undefined
            ? parseInt(marca_agua_tamano, 10)
            : (actual.marca_agua_tamano ?? 560);
        const nuevoTam = Number.isFinite(tamanoParsed) ? Math.max(100, Math.min(2000, tamanoParsed)) : 560;

        const updated = await pool.query(`
            INSERT INTO configuracion_visual (
                id, logo_base64, marca_agua_visible, marca_agua_estilo,
                marca_agua_opacidad, marca_agua_tamano, actualizado_en
            )
            VALUES (1, $1, $2, $3, $4, $5, NOW())
            ON CONFLICT (id) DO UPDATE SET
                logo_base64 = EXCLUDED.logo_base64,
                marca_agua_visible = EXCLUDED.marca_agua_visible,
                marca_agua_estilo = EXCLUDED.marca_agua_estilo,
                marca_agua_opacidad = EXCLUDED.marca_agua_opacidad,
                marca_agua_tamano = EXCLUDED.marca_agua_tamano,
                actualizado_en = NOW()
            RETURNING *
        `, [nuevoLogo, nuevaVis, nuevoEstilo, nuevaOpac, nuevoTam]);

        cacheConfigVisual = updated.rows[0];
        res.json(cacheConfigVisual);
        emitirEventoTiempoReal('config_visual');
    } catch (err) {
        console.error('Error guardando configuracion_visual:', err);
        res.status(500).json({ error: 'Error al guardar el logo en PostgreSQL: ' + err.message });
    }
});

// =====================================================================
// 3. INTEGRANTES / CURULES (CON AUTO-REPARACIÓN Y SINCRONIZACIÓN)
// =====================================================================
app.get('/api/integrantes', async (req, res) => {
    try {
        await asegurarCurulesYAsistencias(pool);

        const result = await pool.query(`
            SELECT DISTINCT ON (LOWER(TRIM(i.nombre_completo)))
                   i.id_integrante,
                   i.nombre_completo,
                   i.id_bancada,
                   i.id_comision,
                   COALESCE(i.es_directiva, FALSE) AS es_directiva,
                   COALESCE(i.activo, TRUE) AS activo,
                   (i.token_sesion_activa IS NOT NULL) AS sesion_activa,
                   COALESCE(b.nombre, 'Independientes') AS bancada,
                   COALESCE(b.nombre, 'Independientes') AS nombre_bancada,
                   COALESCE(c.nombre, 'Sin Comisión') AS comision,
                   COALESCE(c.nombre, 'Sin Comisión') AS nombre_comision
            FROM integrantes i
            LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
            LEFT JOIN comisiones c ON i.id_comision = c.id_comision
            WHERE COALESCE(i.activo, TRUE) = TRUE
            ORDER BY LOWER(TRIM(i.nombre_completo)), i.id_integrante ASC
        `);

        const ordenados = result.rows.sort((a, b) => {
            if (a.es_directiva !== b.es_directiva) return b.es_directiva ? 1 : -1;
            return a.nombre_completo.localeCompare(b.nombre_completo, 'es');
        });

        res.json(ordenados);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/integrantes', verificarAdmin, async (req, res) => {
    try {
        const { nombre_completo, id_bancada, id_comision, es_directiva } = req.body || {};
        if (!nombre_completo || !nombre_completo.trim()) {
            return res.status(400).json({ error: 'El nombre completo es obligatorio.' });
        }

        const nombreLimpio = nombre_completo.trim().replace(/\s+/g, ' ');
        const comId = parseEnteroPositivo(id_comision);
        const banId = parseEnteroPositivo(id_bancada) || 3;

        const existe = await pool.query(
            'SELECT id_integrante FROM integrantes WHERE LOWER(TRIM(nombre_completo)) = LOWER($1)',
            [nombreLimpio]
        );
        if (existe.rows.length > 0) {
            return res.status(400).json({ error: `La curul de "${nombreLimpio}" ya está registrada.` });
        }

        const inserted = await pool.query(`
            INSERT INTO integrantes (nombre_completo, id_bancada, id_comision, es_directiva, activo)
            VALUES ($1, $2, $3, $4, TRUE)
            RETURNING *
        `, [nombreLimpio, banId, comId, Boolean(es_directiva)]);

        const nuevo = inserted.rows[0];

        await pool.query(`
            INSERT INTO asistencias (id_sesion, id_integrante, estado)
            SELECT s.id_sesion, $1, 'Ausente'
            FROM sesiones s
            WHERE s.id_comision IS NULL OR s.id_comision = $2
            ON CONFLICT (id_sesion, id_integrante) DO NOTHING
        `, [nuevo.id_integrante, comId]);

        res.status(201).json(nuevo);
        emitirEventoTiempoReal('integrantes');
        emitirEventoTiempoReal('asistencias');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/integrantes/:id', verificarAdmin, async (req, res) => {
    try {
        const idInt = parseEnteroPositivo(req.params.id);
        if (!idInt) {
            return res.status(400).json({ error: 'ID de curul no válido.' });
        }
        const { nombre_completo, id_bancada, id_comision, es_directiva } = req.body || {};
        if (!nombre_completo || !nombre_completo.trim()) {
            return res.status(400).json({ error: 'El nombre completo es obligatorio.' });
        }

        const comId = parseEnteroPositivo(id_comision);
        const banId = parseEnteroPositivo(id_bancada) || 3;
        const nombreLimpio = nombre_completo.trim().replace(/\s+/g, ' ');

        const updated = await pool.query(`
            UPDATE integrantes
            SET nombre_completo = $1, id_bancada = $2, id_comision = $3, es_directiva = $4, activo = TRUE
            WHERE id_integrante = $5
            RETURNING *
        `, [nombreLimpio, banId, comId, Boolean(es_directiva), idInt]);

        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Curul no encontrada.' });
        }

        await pool.query(`
            INSERT INTO asistencias (id_sesion, id_integrante, estado)
            SELECT s.id_sesion, $1, 'Ausente'
            FROM sesiones s
            WHERE s.id_comision IS NULL OR s.id_comision = $2
            ON CONFLICT (id_sesion, id_integrante) DO NOTHING
        `, [idInt, comId]);

        res.json(updated.rows[0]);
        emitirEventoTiempoReal('integrantes');
        emitirEventoTiempoReal('asistencias');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/integrantes/:id', verificarAdmin, async (req, res) => {
    try {
        const idInt = parseEnteroPositivo(req.params.id);
        if (!idInt) {
            return res.status(400).json({ error: 'ID de curul no válido.' });
        }
        limpiarSesionConcejalEnMemoria(idInt);
        const delRes = await pool.query('DELETE FROM integrantes WHERE id_integrante = $1 RETURNING id_integrante', [idInt]);
        if (delRes.rows.length === 0) {
            return res.status(404).json({ error: 'Curul no encontrada.' });
        }
        res.json({ ok: true });
        emitirEventoTiempoReal('integrantes');
        emitirEventoTiempoReal('asistencias');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =====================================================================
// 4. SESIONES Y LLAMADO A LISTA / QUÓRUM
// =====================================================================
app.get('/api/sesiones', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM sesiones ORDER BY id_sesion DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/sesiones', verificarAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { titulo, tipo_sesion, id_comision } = req.body || {};
        if (!titulo || !titulo.trim()) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'El título de la sesión es obligatorio.' });
        }

        const comId = parseEnteroPositivo(id_comision);

        await asegurarCurulesYAsistencias(client);

        const sesRes = await client.query(`
            INSERT INTO sesiones (titulo, tipo_sesion, id_comision)
            VALUES ($1, $2, $3)
            RETURNING *
        `, [titulo.trim(), (tipo_sesion || 'Plenaria').trim(), comId]);

        const nuevaSesion = sesRes.rows[0];

        const intQuery = comId
            ? await client.query('SELECT DISTINCT id_integrante FROM integrantes WHERE COALESCE(activo, TRUE) = TRUE AND id_comision = $1', [comId])
            : await client.query('SELECT DISTINCT id_integrante FROM integrantes WHERE COALESCE(activo, TRUE) = TRUE');

        for (const row of intQuery.rows) {
            await client.query(`
                INSERT INTO asistencias (id_sesion, id_integrante, estado)
                VALUES ($1, $2, 'Ausente')
                ON CONFLICT (id_sesion, id_integrante) DO NOTHING
            `, [nuevaSesion.id_sesion, row.id_integrante]);
        }

        await client.query('COMMIT');
        res.status(201).json(nuevaSesion);
        emitirEventoTiempoReal('sesiones');
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

app.delete('/api/sesiones/:id', verificarAdmin, async (req, res) => {
    try {
        const idSes = parseEnteroPositivo(req.params.id);
        if (!idSes) {
            return res.status(400).json({ error: 'ID de sesión no válido.' });
        }
        const delRes = await pool.query('DELETE FROM sesiones WHERE id_sesion = $1 RETURNING id_sesion', [idSes]);
        if (delRes.rows.length === 0) {
            return res.status(404).json({ error: 'Sesión no encontrada.' });
        }
        res.json({ ok: true });
        emitirEventoTiempoReal('sesiones');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/asistencias/:id_sesion', async (req, res) => {
    try {
        const idSes = parseEnteroPositivo(req.params.id_sesion);
        if (!idSes) {
            return res.status(400).json({ error: 'ID de sesión no válido.' });
        }

        await asegurarCurulesYAsistencias(pool);

        const result = await pool.query(`
            SELECT DISTINCT ON (a.id_integrante)
                   a.id_asistencia,
                   a.id_sesion,
                   a.id_integrante,
                   a.estado,
                   i.nombre_completo,
                   i.id_bancada,
                   i.id_comision,
                   COALESCE(i.es_directiva, FALSE) AS es_directiva,
                   COALESCE(b.nombre, 'Independientes') AS bancada,
                   COALESCE(b.nombre, 'Independientes') AS nombre_bancada,
                   COALESCE(c.nombre, 'Sin Comisión') AS comision,
                   COALESCE(c.nombre, 'Sin Comisión') AS nombre_comision
            FROM asistencias a
            JOIN integrantes i ON a.id_integrante = i.id_integrante
            LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
            LEFT JOIN comisiones c ON i.id_comision = c.id_comision
            WHERE a.id_sesion = $1 AND COALESCE(i.activo, TRUE) = TRUE
            ORDER BY a.id_integrante, a.id_asistencia ASC
        `, [idSes]);

        const ordenados = result.rows.sort((a, b) => {
            if (a.es_directiva !== b.es_directiva) return b.es_directiva ? 1 : -1;
            return a.nombre_completo.localeCompare(b.nombre_completo, 'es');
        });

        res.json(ordenados);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/asistencias/:id_asistencia', verificarAdmin, async (req, res) => {
    try {
        const idAsis = parseEnteroPositivo(req.params.id_asistencia);
        if (!idAsis) {
            return res.status(400).json({ error: 'ID de asistencia no válido.' });
        }
        const { estado } = req.body || {};
        if (!estado || !String(estado).trim()) {
            return res.status(400).json({ error: 'Debe indicar el estado de asistencia.' });
        }
        const updated = await pool.query(
            'UPDATE asistencias SET estado = $1, hora_registro = NOW() WHERE id_asistencia = $2 RETURNING id_asistencia, estado',
            [String(estado).trim(), idAsis]
        );
        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Registro de asistencia no encontrado.' });
        }
        res.json(updated.rows[0]);
        emitirEventoTiempoReal('asistencias');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/asistencias/sesion/:id_sesion/todos-presentes', verificarAdmin, async (req, res) => {
    try {
        const idSes = parseEnteroPositivo(req.params.id_sesion);
        if (!idSes) {
            return res.status(400).json({ error: 'ID de sesión no válido.' });
        }
        await pool.query(
            "UPDATE asistencias SET estado = 'Presente', hora_registro = NOW() WHERE id_sesion = $1",
            [idSes]
        );
        res.json({ ok: true });
        emitirEventoTiempoReal('asistencias');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =====================================================================
// 5. USO DE LA PALABRA (ORDEN DE LLEGADA SIN DUPLICADOS)
// =====================================================================
app.get('/api/intervenciones/:id_sesion', async (req, res) => {
    try {
        const idSes = parseEnteroPositivo(req.params.id_sesion);
        if (!idSes) {
            return res.status(400).json({ error: 'ID de sesión no válido.' });
        }

        const result = await pool.query(`
            SELECT iv.id_intervencion, iv.id_sesion, iv.id_integrante, iv.orden_turno,
                   iv.tipo_intervencion, iv.motivo_detalle, iv.tiempo_asignado_seg,
                   iv.tiempo_usado_seg, iv.estado,
                   i.nombre_completo,
                   i.id_bancada,
                   i.id_comision,
                   COALESCE(b.nombre, 'Independientes') AS bancada,
                   COALESCE(b.nombre, 'Independientes') AS nombre_bancada,
                   COALESCE(c.nombre, 'Sin Comisión') AS comision,
                   COALESCE(c.nombre, 'Sin Comisión') AS nombre_comision
            FROM intervenciones iv
            JOIN integrantes i ON iv.id_integrante = i.id_integrante
            LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
            LEFT JOIN comisiones c ON i.id_comision = c.id_comision
            WHERE iv.id_sesion = $1
            ORDER BY iv.orden_turno ASC, iv.id_intervencion ASC
        `, [idSes]);

        const ordenados = result.rows.map((fila, idx) => ({
            ...fila,
            orden_turno: idx + 1
        }));

        res.json(ordenados);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/intervenciones/solicitar', verificarConcejal, async (req, res) => {
    const id_integrante = req.concejal.id_integrante;
    const idSes = parseEnteroPositivo(req.body?.id_sesion);
    if (!idSes) {
        return res.status(400).json({ error: 'No hay ninguna sesión activa seleccionada.' });
    }

    const llaveBloqueo = `${idSes}-${id_integrante}`;
    if (solicitudesEnProceso.has(llaveBloqueo)) {
        return res.status(429).json({ error: 'Ya se está procesando tu solicitud de turno.' });
    }
    solicitudesEnProceso.add(llaveBloqueo);

    try {
        const { tipo_intervencion, motivo_detalle } = req.body || {};
        if (!tipo_intervencion || !tipo_intervencion.trim()) {
            return res.status(400).json({ error: 'Debe seleccionar el motivo de su intervención.' });
        }

        const existente = await pool.query(`
            SELECT id_intervencion, orden_turno
            FROM intervenciones
            WHERE id_sesion = $1 AND id_integrante = $2
              AND LOWER(COALESCE(estado, '')) NOT IN ('finalizada', 'cancelada')
        `, [idSes, id_integrante]);

        if (existente.rows.length > 0) {
            return res.status(400).json({
                error: 'Ya tienes una solicitud activa en esta sesión.'
            });
        }

        const tipoNorm = normalizar(tipo_intervencion);
        let tiempoSeg = 180;
        if (tipoNorm.includes('mocion')) tiempoSeg = 60;
        else if (tipoNorm.includes('proposicion')) tiempoSeg = 180;

        const maxRes = await pool.query(
            'SELECT COALESCE(MAX(orden_turno), 0) + 1 AS siguiente FROM intervenciones WHERE id_sesion = $1',
            [idSes]
        );
        const siguienteTurno = maxRes.rows[0].siguiente;

        const inserted = await pool.query(`
            INSERT INTO intervenciones (id_sesion, id_integrante, orden_turno, tipo_intervencion, motivo_detalle, tiempo_asignado_seg, estado)
            VALUES ($1, $2, $3, $4, $5, $6, 'Pendiente')
            RETURNING *
        `, [
            idSes,
            id_integrante,
            siguienteTurno,
            tipo_intervencion.trim(),
            (motivo_detalle || '').trim() || null,
            tiempoSeg
        ]);

        const activosRes = await pool.query(
            `SELECT COUNT(*)::int AS pos
             FROM intervenciones
             WHERE id_sesion = $1
               AND LOWER(COALESCE(estado, '')) NOT IN ('finalizada', 'cancelada')
               AND id_intervencion <= $2`,
            [idSes, inserted.rows[0].id_intervencion]
        );

        res.status(201).json({ turno: activosRes.rows[0].pos, intervencion: inserted.rows[0] });
        emitirEventoTiempoReal('intervenciones');
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'Ya tienes una solicitud de turno activa en esta sesión.' });
        }
        res.status(500).json({ error: err.message });
    } finally {
        solicitudesEnProceso.delete(llaveBloqueo);
    }
});

app.delete('/api/intervenciones/solicitar/:id', verificarConcejal, async (req, res) => {
    try {
        const idIntv = parseEnteroPositivo(req.params.id);
        if (!idIntv) {
            return res.status(400).json({ error: 'ID de turno no válido.' });
        }
        const id_integrante = req.concejal.id_integrante;

        const check = await pool.query(
            'SELECT * FROM intervenciones WHERE id_intervencion = $1 AND id_integrante = $2',
            [idIntv, id_integrante]
        );
        if (check.rows.length === 0) {
            return res.status(404).json({ error: 'Turno no encontrado o no pertenece a su curul.' });
        }
        if (check.rows[0].estado !== 'Pendiente' && check.rows[0].estado !== 'En Espera') {
            return res.status(400).json({ error: 'Solo se pueden cancelar turnos que aún estén pendientes.' });
        }

        await pool.query('DELETE FROM intervenciones WHERE id_intervencion = $1', [idIntv]);
        res.json({ ok: true });
        emitirEventoTiempoReal('intervenciones');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/intervenciones', verificarAdmin, async (req, res) => {
    try {
        const { id_sesion, id_integrante, tipo_intervencion, tiempo_asignado_seg, motivo_detalle } = req.body || {};
        const idSes = parseEnteroPositivo(id_sesion);
        const idInt = parseEnteroPositivo(id_integrante);

        if (!idSes || !idInt) {
            return res.status(400).json({ error: 'Debe seleccionar una sesión y un concejal válidos.' });
        }

        const maxRes = await pool.query(
            'SELECT COALESCE(MAX(orden_turno), 0) + 1 AS siguiente FROM intervenciones WHERE id_sesion = $1',
            [idSes]
        );
        const siguienteTurno = maxRes.rows[0].siguiente;

        const inserted = await pool.query(`
            INSERT INTO intervenciones (id_sesion, id_integrante, orden_turno, tipo_intervencion, motivo_detalle, tiempo_asignado_seg, estado)
            VALUES ($1, $2, $3, $4, $5, $6, 'Pendiente')
            RETURNING *
        `, [
            idSes,
            idInt,
            siguienteTurno,
            (tipo_intervencion || 'Presentar Proposición').trim(),
            motivo_detalle || null,
            parseInt(tiempo_asignado_seg, 10) || 180
        ]);

        res.status(201).json(inserted.rows[0]);
        emitirEventoTiempoReal('intervenciones');
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'Ese concejal ya tiene un turno activo en esta sesión.' });
        }
        res.status(500).json({ error: err.message });
    }
});

const ESTADOS_INTERVENCION_VALIDOS = new Set(['Pendiente', 'En Espera', 'En Curso', 'Finalizada', 'Cancelada']);

app.put('/api/intervenciones/:id', verificarAdmin, async (req, res) => {
    try {
        const idIntv = parseEnteroPositivo(req.params.id);
        if (!idIntv) {
            return res.status(400).json({ error: 'ID de intervención no válido.' });
        }
        const { tiempo_usado_seg, estado } = req.body || {};
        const estadoFinal = estado || 'En Curso';
        if (!ESTADOS_INTERVENCION_VALIDOS.has(estadoFinal)) {
            return res.status(400).json({ error: 'Estado de intervención no válido.' });
        }
        const tiempoNum = Math.max(0, parseInt(tiempo_usado_seg, 10) || 0);

        const updated = await pool.query(
            'UPDATE intervenciones SET tiempo_usado_seg = $1, estado = $2 WHERE id_intervencion = $3 RETURNING id_intervencion',
            [tiempoNum, estadoFinal, idIntv]
        );
        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Intervención no encontrada.' });
        }
        res.json({ ok: true });
        emitirEventoTiempoReal('intervenciones');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/intervenciones/:id', verificarAdmin, async (req, res) => {
    try {
        const idIntv = parseEnteroPositivo(req.params.id);
        if (!idIntv) {
            return res.status(400).json({ error: 'ID de intervención no válido.' });
        }
        const delRes = await pool.query('DELETE FROM intervenciones WHERE id_intervencion = $1 RETURNING id_intervencion', [idIntv]);
        if (delRes.rows.length === 0) {
            return res.status(404).json({ error: 'Intervención no encontrada.' });
        }
        res.json({ ok: true });
        emitirEventoTiempoReal('intervenciones');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =====================================================================
// 5B. MOCIONES Y ALERTA GLOBAL DE INTERRUPCIÓN (CONCEJALES Y ADMIN)
// =====================================================================
app.get('/api/mociones/:id_sesion', async (req, res) => {
    try {
        const idSes = parseEnteroPositivo(req.params.id_sesion);
        if (!idSes) {
            return res.status(400).json({ error: 'ID de sesión no válido.' });
        }

        await asegurarTablaMociones(pool);

        const existeTablaAdmins = await pool.query(`
            SELECT EXISTS (
                SELECT 1 FROM information_schema.tables
                WHERE table_schema = 'public' AND table_name = 'administradores_registro'
            ) AS existe
        `);

        const usarJoinAdmins = existeTablaAdmins.rows[0]?.existe;

        const sql = usarJoinAdmins
            ? `
                SELECT m.id_mocion, m.id_sesion, m.id_integrante, m.id_admin, m.tipo_mocion,
                       m.estado, m.fecha_solicitud, m.atendida_en,
                       COALESCE(m.nombre_solicitante, i.nombre_completo, a.nombre_admin, 'Mesa Directiva') AS nombre_completo,
                       COALESCE(m.nombre_solicitante, i.nombre_completo, a.nombre_admin, 'Mesa Directiva') AS solicitante,
                       COALESCE(m.cargo_solicitante, a.cargo_admin) AS cargo_admin,
                       CASE
                           WHEN m.id_integrante IS NULL THEN COALESCE(m.cargo_solicitante, a.cargo_admin, 'Mesa Directiva')
                           ELSE COALESCE(b.nombre, 'Independientes')
                       END AS bancada,
                       CASE
                           WHEN m.id_integrante IS NULL THEN COALESCE(m.cargo_solicitante, a.cargo_admin, 'Mesa Directiva')
                           ELSE COALESCE(b.nombre, 'Independientes')
                       END AS nombre_bancada
                FROM mociones m
                LEFT JOIN integrantes i ON m.id_integrante = i.id_integrante
                LEFT JOIN administradores_registro a ON m.id_admin = a.id_admin
                LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
                WHERE m.id_sesion = $1
                ORDER BY m.id_mocion DESC
            `
            : `
                SELECT m.id_mocion, m.id_sesion, m.id_integrante, m.id_admin, m.tipo_mocion,
                       m.estado, m.fecha_solicitud, m.atendida_en,
                       COALESCE(m.nombre_solicitante, i.nombre_completo, 'Mesa Directiva') AS nombre_completo,
                       COALESCE(m.nombre_solicitante, i.nombre_completo, 'Mesa Directiva') AS solicitante,
                       m.cargo_solicitante AS cargo_admin,
                       CASE
                           WHEN m.id_integrante IS NULL THEN COALESCE(m.cargo_solicitante, 'Mesa Directiva')
                           ELSE COALESCE(b.nombre, 'Independientes')
                       END AS bancada,
                       CASE
                           WHEN m.id_integrante IS NULL THEN COALESCE(m.cargo_solicitante, 'Mesa Directiva')
                           ELSE COALESCE(b.nombre, 'Independientes')
                       END AS nombre_bancada
                FROM mociones m
                LEFT JOIN integrantes i ON m.id_integrante = i.id_integrante
                LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
                WHERE m.id_sesion = $1
                ORDER BY m.id_mocion DESC
            `;

        const result = await pool.query(sql, [idSes]);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/mociones', verificarConcejalOAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await asegurarTablaMociones(client);
        await client.query('BEGIN');
        const { id_sesion, tipo_mocion, id_integrante: idIntegranteBody } = req.body || {};
        let idSes = parseEnteroPositivo(id_sesion);

        if (!idSes) {
            const ultSes = await client.query('SELECT id_sesion FROM sesiones ORDER BY id_sesion DESC LIMIT 1');
            if (ultSes.rows.length > 0) {
                idSes = ultSes.rows[0].id_sesion;
            }
        }

        if (!idSes) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No hay ninguna sesión creada en el sistema.' });
        }

        const tipoNorm = normalizar(tipo_mocion);
        let tipoLimpio = '';
        if (tipoNorm.includes('replica')) tipoLimpio = 'Moción de Réplica';
        else if (tipoNorm.includes('orden')) tipoLimpio = 'Moción de Orden';
        else if (tipoNorm.includes('ilustracion')) tipoLimpio = 'Moción de Suficiente Ilustración';

        if (!tipoLimpio) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Tipo de moción no válido. Solo se permite Moción de Réplica, Moción de Orden o Moción de Suficiente Ilustración.' });
        }

        await client.query(`
            UPDATE intervenciones
            SET estado = 'En Espera'
            WHERE id_sesion = $1 AND estado = 'En Curso'
        `, [idSes]);

        const { rol, usuario } = req.sesionActiva;
        const esAdmin = rol === 'admin';

        let idIntegrante = esAdmin ? parseEnteroPositivo(idIntegranteBody) : usuario.id_integrante;
        const idAdmin = esAdmin ? (usuario.id_admin || null) : null;
        let nombreSolicitante = esAdmin
            ? (usuario.nombre_admin || 'Administrador')
            : usuario.nombre_completo;
        let cargoSolicitante = esAdmin
            ? (usuario.cargo_admin || 'Mesa Directiva')
            : null;
        let bancadaEtiqueta = esAdmin
            ? (usuario.cargo_admin || 'Mesa Directiva')
            : (usuario.bancada || 'Independientes');

        if (esAdmin && idIntegrante) {
            const concRes = await client.query(`
                SELECT i.nombre_completo, COALESCE(b.nombre, 'Independientes') AS bancada
                FROM integrantes i
                LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
                WHERE i.id_integrante = $1
            `, [idIntegrante]);
            if (concRes.rows.length > 0) {
                nombreSolicitante = concRes.rows[0].nombre_completo;
                cargoSolicitante = null;
                bancadaEtiqueta = concRes.rows[0].bancada;
            }
        }

        const inserted = await client.query(`
            INSERT INTO mociones (
                id_sesion, id_integrante, id_admin,
                nombre_solicitante, cargo_solicitante, tipo_mocion, estado
            )
            VALUES ($1, $2, $3, $4, $5, $6, 'Activa')
            RETURNING *
        `, [idSes, idIntegrante, idAdmin, nombreSolicitante, cargoSolicitante, tipoLimpio]);

        await client.query('COMMIT');

        const mocionCompleta = {
            ...inserted.rows[0],
            nombre_completo: nombreSolicitante,
            solicitante: nombreSolicitante,
            cargo_admin: cargoSolicitante,
            bancada: bancadaEtiqueta,
            nombre_bancada: bancadaEtiqueta
        };

        res.status(201).json(mocionCompleta);
        emitirEventoTiempoReal('intervenciones');
        emitirEventoTiempoReal('mociones');
        emitirEventoTiempoReal('mocion_urgente', { mocion: mocionCompleta });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

app.put('/api/mociones/:id/atender', verificarAdmin, async (req, res) => {
    try {
        const idMoc = parseEnteroPositivo(req.params.id);
        if (!idMoc) {
            return res.status(400).json({ error: 'ID de moción no válido.' });
        }
        await asegurarTablaMociones(pool);
        const updated = await pool.query(`
            UPDATE mociones
            SET estado = 'Atendida', atendida_en = NOW()
            WHERE id_mocion = $1
            RETURNING *
        `, [idMoc]);

        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Moción no encontrada.' });
        }

        res.json(updated.rows[0]);
        emitirEventoTiempoReal('mociones');
        emitirEventoTiempoReal('mocion_atendida', { id_mocion: updated.rows[0].id_mocion });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/mociones/:id', verificarAdmin, async (req, res) => {
    try {
        const idMoc = parseEnteroPositivo(req.params.id);
        if (!idMoc) {
            return res.status(400).json({ error: 'ID de moción no válido.' });
        }
        await asegurarTablaMociones(pool);
        const deleted = await pool.query(
            'DELETE FROM mociones WHERE id_mocion = $1 RETURNING id_mocion, estado',
            [idMoc]
        );

        if (deleted.rows.length === 0) {
            return res.status(404).json({ error: 'Moción no encontrada.' });
        }

        res.json({ ok: true });
        if (deleted.rows[0].estado === 'Activa') {
            emitirEventoTiempoReal('mocion_atendida', { id_mocion: deleted.rows[0].id_mocion });
        }
        emitirEventoTiempoReal('mociones');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =====================================================================
// 6. PROPOSICIONES Y DOCUMENTOS (VISIBLES PARA TODOS Y CARGA LIGERA)
// =====================================================================
app.get('/api/proyectos', async (req, res) => {
    try {
        const sesion = obtenerUsuarioOpcional(req);
        const puedeVerPrivados = sesion && (sesion.rol === 'admin' || sesion.rol === 'concejal');

        const query = `
            SELECT p.id_proyecto, p.codigo_radicado, p.titulo, p.descripcion,
                   COALESCE(i.nombre_completo, p.autor, 'Mesa Directiva') AS autor,
                   p.id_autor, p.id_comision_asignada,
                   COALESCE(c.nombre, 'Plenaria') AS comision,
                   COALESCE(c.nombre, 'Plenaria') AS nombre_comision,
                   p.tipo_documento, p.estado,
                   COALESCE(p.visible_publico, TRUE) AS visible_publico,
                   COALESCE(p.visible_publico, TRUE) AS es_publico,
                   p.archivo_nombre,
                   p.archivo_tipo,
                   (p.archivo_contenido IS NOT NULL OR p.archivo_html IS NOT NULL) AS tiene_adjunto,
                   (p.archivo_contenido IS NOT NULL OR p.archivo_html IS NOT NULL) AS tiene_archivo,
                   uv.resultado_final AS resultado_votacion,
                   p.fecha_radicacion
            FROM proyectos p
            LEFT JOIN integrantes i ON p.id_autor = i.id_integrante
            LEFT JOIN comisiones c ON p.id_comision_asignada = c.id_comision
            LEFT JOIN LATERAL (
                SELECT resultado_final
                FROM votaciones
                WHERE id_proyecto = p.id_proyecto AND estado = 'Cerrada'
                ORDER BY id_votacion DESC
                LIMIT 1
            ) uv ON TRUE
            ${puedeVerPrivados ? '' : 'WHERE COALESCE(p.visible_publico, TRUE) = TRUE'}
            ORDER BY p.id_proyecto ASC
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/proyectos/:id', async (req, res) => {
    try {
        const idProy = parseEnteroPositivo(req.params.id);
        if (!idProy) {
            return res.status(400).json({ error: 'ID de proposición no válido.' });
        }

        const result = await pool.query(`
            SELECT p.id_proyecto, p.codigo_radicado, p.titulo, p.descripcion,
                   COALESCE(i.nombre_completo, p.autor, 'Mesa Directiva') AS autor,
                   p.id_autor, p.id_comision_asignada,
                   COALESCE(c.nombre, 'Plenaria') AS comision,
                   COALESCE(c.nombre, 'Plenaria') AS nombre_comision,
                   p.tipo_documento, p.estado,
                   COALESCE(p.visible_publico, TRUE) AS visible_publico,
                   COALESCE(p.visible_publico, TRUE) AS es_publico,
                   p.archivo_nombre,
                   p.archivo_tipo,
                   (p.archivo_contenido IS NOT NULL OR p.archivo_html IS NOT NULL) AS tiene_adjunto,
                   (p.archivo_contenido IS NOT NULL OR p.archivo_html IS NOT NULL) AS tiene_archivo,
                   p.archivo_contenido,
                   p.archivo_contenido AS archivo_url,
                   p.archivo_contenido AS archivo_base64,
                   p.archivo_html,
                   p.fecha_radicacion
            FROM proyectos p
            LEFT JOIN integrantes i ON p.id_autor = i.id_integrante
            LEFT JOIN comisiones c ON p.id_comision_asignada = c.id_comision
            WHERE p.id_proyecto = $1
        `, [idProy]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Proposición no encontrada.' });
        }

        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

async function generarCodigoInterno(tipoDoc) {
    const countRes = await pool.query('SELECT COUNT(*)::int AS total FROM proyectos');
    const consecutivo = String(countRes.rows[0].total + 1).padStart(3, '0');
    const prefijo = normalizar(tipoDoc).includes('proposicion') ? 'PROP' : 'DOC';
    return `${prefijo}-${consecutivo}-${new Date().getFullYear()}`;
}

async function radicarProposicionAdminHandler(req, res) {
    try {
        const {
            titulo,
            descripcion,
            autor,
            id_autor,
            id_comision_asignada,
            id_comision,
            visible_publico,
            es_publico
        } = req.body || {};

        if (!titulo || !titulo.trim()) {
            return res.status(400).json({ error: 'El título de la proposición es obligatorio.' });
        }

        let nombreAutor = (autor && autor.trim()) ? autor.trim() : (req.admin?.nombre_admin || 'Mesa Directiva');
        const autorId = parseEnteroPositivo(id_autor);
        if (autorId) {
            const auRes = await pool.query('SELECT nombre_completo FROM integrantes WHERE id_integrante = $1', [autorId]);
            if (auRes.rows.length > 0) nombreAutor = auRes.rows[0].nombre_completo;
        }

        const codigoInterno = await generarCodigoInterno('Proposición');
        const rawCom = id_comision_asignada !== undefined ? id_comision_asignada : id_comision;
        const comId = parseEnteroPositivo(rawCom);
        const rawVis = visible_publico !== undefined ? visible_publico : es_publico;
        const esPublico = rawVis !== false && rawVis !== 'false';
        const archivo = extraerArchivoDesdeBody(req.body);

        const inserted = await pool.query(`
            INSERT INTO proyectos (
                codigo_radicado, titulo, descripcion, autor, id_autor,
                id_comision_asignada, tipo_documento, estado, visible_publico,
                archivo_nombre, archivo_tipo, archivo_contenido, archivo_html
            )
            VALUES ($1, $2, $3, $4, $5, $6, 'Proposición', 'Radicado', $7, $8, $9, $10, $11)
            RETURNING *
        `, [
            codigoInterno,
            titulo.trim(),
            (descripcion || '').trim(),
            nombreAutor,
            autorId,
            comId,
            esPublico,
            archivo.archivo_nombre,
            archivo.archivo_tipo,
            archivo.archivo_contenido,
            archivo.archivo_html
        ]);

        const fila = inserted.rows[0];
        res.status(201).json({
            ...fila,
            archivo_url: fila.archivo_contenido,
            archivo_base64: fila.archivo_contenido,
            es_publico: fila.visible_publico,
            tiene_adjunto: Boolean(fila.archivo_contenido || fila.archivo_html),
            proyecto: fila,
            codigo_radicado: fila.codigo_radicado
        });
        emitirEventoTiempoReal('proyectos');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
}

app.post('/api/proyectos/concejal', verificarAdmin, radicarProposicionAdminHandler);
app.post('/api/proposiciones/radicar', verificarAdmin, radicarProposicionAdminHandler);

app.post('/api/proyectos', verificarAdmin, async (req, res) => {
    try {
        const {
            codigo_radicado,
            titulo,
            descripcion,
            id_autor,
            id_integrante_autor,
            id_comision_asignada,
            id_comision,
            tipo_documento,
            autor,
            visible_publico,
            es_publico
        } = req.body || {};

        if (!titulo || !titulo.trim()) {
            return res.status(400).json({ error: 'El título de la proposición o documento es obligatorio.' });
        }

        let nombreAutor = (autor && autor.trim()) ? autor.trim() : 'Mesa Directiva';
        const rawAutorId = id_autor !== undefined ? id_autor : id_integrante_autor;
        const autorId = parseEnteroPositivo(rawAutorId);
        if (autorId) {
            const auRes = await pool.query('SELECT nombre_completo FROM integrantes WHERE id_integrante = $1', [autorId]);
            if (auRes.rows.length > 0) nombreAutor = auRes.rows[0].nombre_completo;
        }

        const tipoDoc = tipo_documento || 'Proposición';
        const codigoFinal = (codigo_radicado && codigo_radicado.trim())
            ? codigo_radicado.trim()
            : await generarCodigoInterno(tipoDoc);

        const rawCom = id_comision_asignada !== undefined ? id_comision_asignada : id_comision;
        const comId = parseEnteroPositivo(rawCom);
        const rawVis = visible_publico !== undefined ? visible_publico : es_publico;
        const esPublico = rawVis !== false && rawVis !== 'false';
        const archivo = extraerArchivoDesdeBody(req.body);

        const inserted = await pool.query(`
            INSERT INTO proyectos (
                codigo_radicado, titulo, descripcion, autor, id_autor,
                id_comision_asignada, tipo_documento, estado, visible_publico,
                archivo_nombre, archivo_tipo, archivo_contenido, archivo_html
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, 'Radicado', $8, $9, $10, $11, $12)
            RETURNING *
        `, [
            codigoFinal,
            titulo.trim(),
            (descripcion || '').trim(),
            nombreAutor,
            autorId,
            comId,
            tipoDoc,
            esPublico,
            archivo.archivo_nombre,
            archivo.archivo_tipo,
            archivo.archivo_contenido,
            archivo.archivo_html
        ]);

        const fila = inserted.rows[0];
        res.status(201).json({
            ...fila,
            archivo_url: fila.archivo_contenido,
            archivo_base64: fila.archivo_contenido,
            es_publico: fila.visible_publico,
            tiene_adjunto: Boolean(fila.archivo_contenido || fila.archivo_html)
        });
        emitirEventoTiempoReal('proyectos');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/proyectos/:id/estado', verificarAdmin, async (req, res) => {
    try {
        const idProy = parseEnteroPositivo(req.params.id);
        if (!idProy) {
            return res.status(400).json({ error: 'ID de proposición no válido.' });
        }
        if (!req.body?.estado || !String(req.body.estado).trim()) {
            return res.status(400).json({ error: 'Debe indicar el nuevo estado.' });
        }
        const upd = await pool.query(
            'UPDATE proyectos SET estado = $1 WHERE id_proyecto = $2 RETURNING id_proyecto',
            [String(req.body.estado).trim(), idProy]
        );
        if (upd.rows.length === 0) {
            return res.status(404).json({ error: 'Proposición no encontrada.' });
        }
        res.json({ ok: true });
        emitirEventoTiempoReal('proyectos');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/proyectos/:id/visibilidad', verificarAdmin, async (req, res) => {
    try {
        const idProy = parseEnteroPositivo(req.params.id);
        if (!idProy) {
            return res.status(400).json({ error: 'ID de proposición no válido.' });
        }
        const rawVis = req.body?.visible_publico !== undefined ? req.body.visible_publico : req.body?.es_publico;
        const esPublico = Boolean(rawVis);
        const upd = await pool.query(
            'UPDATE proyectos SET visible_publico = $1 WHERE id_proyecto = $2 RETURNING id_proyecto',
            [esPublico, idProy]
        );
        if (upd.rows.length === 0) {
            return res.status(404).json({ error: 'Proposición no encontrada.' });
        }
        res.json({ ok: true });
        emitirEventoTiempoReal('proyectos');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/proyectos/:id', verificarAdmin, async (req, res) => {
    try {
        const idProy = parseEnteroPositivo(req.params.id);
        if (!idProy) {
            return res.status(400).json({ error: 'ID de proposición no válido.' });
        }
        const del = await pool.query('DELETE FROM proyectos WHERE id_proyecto = $1 RETURNING id_proyecto', [idProy]);
        if (del.rows.length === 0) {
            return res.status(404).json({ error: 'Proposición no encontrada.' });
        }
        res.json({ ok: true });
        emitirEventoTiempoReal('proyectos');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =====================================================================
// 6A. REPORTE Y ACTA OFICIAL DE INICIATIVAS / BALANCE LEGISLATIVO
// =====================================================================
async function obtenerBalanceLegislativoHandler(req, res) {
    try {
        const sesion = obtenerUsuarioOpcional(req);
        const puedeVerPrivados = sesion && (sesion.rol === 'admin' || sesion.rol === 'concejal');
        const idSesFiltro = parseEnteroPositivo(req.query?.id_sesion);

        const proyRes = await pool.query(`
            SELECT p.id_proyecto, p.codigo_radicado, p.titulo, p.descripcion,
                   COALESCE(i.nombre_completo, p.autor, 'Mesa Directiva') AS autor,
                   COALESCE(c.nombre, 'Plenaria') AS comision,
                   p.tipo_documento, p.estado, COALESCE(p.visible_publico, TRUE) AS visible_publico, p.fecha_radicacion
            FROM proyectos p
            LEFT JOIN integrantes i ON p.id_autor = i.id_integrante
            LEFT JOIN comisiones c ON p.id_comision_asignada = c.id_comision
            ${puedeVerPrivados ? '' : 'WHERE COALESCE(p.visible_publico, TRUE) = TRUE'}
            ORDER BY p.id_proyecto ASC
        `);

        const votRes = await pool.query(`
            SELECT v.id_votacion, v.id_sesion, v.id_proyecto, v.ronda_numero, v.resultado_final, v.estado,
                   COUNT(CASE WHEN UPPER(TRIM(vo.opcion)) = 'SI' THEN 1 END)::int AS votos_si,
                   COUNT(CASE WHEN UPPER(TRIM(vo.opcion)) = 'NO' THEN 1 END)::int AS votos_no,
                   COUNT(CASE WHEN UPPER(TRIM(vo.opcion)) = 'ABSTENCION' THEN 1 END)::int AS votos_abs
            FROM votaciones v
            LEFT JOIN votos vo ON v.id_votacion = vo.id_votacion
            WHERE v.id_proyecto IS NOT NULL
              ${idSesFiltro ? 'AND (v.id_sesion = $1 OR v.id_sesion IS NULL)' : ''}
            GROUP BY v.id_votacion
            ORDER BY v.id_votacion DESC
        `, idSesFiltro ? [idSesFiltro] : []);

        const votacionPorProyecto = new Map();
        for (const v of votRes.rows) {
            if (!votacionPorProyecto.has(v.id_proyecto)) {
                votacionPorProyecto.set(v.id_proyecto, v);
            }
        }

        const todas = proyRes.rows.map((p) => {
            const vot = votacionPorProyecto.get(p.id_proyecto) || null;
            return {
                ...p,
                radicado: p.codigo_radicado,
                ponente: p.autor,
                votacion: vot ? {
                    votos_si: vot.votos_si,
                    votos_no: vot.votos_no,
                    votos_abs: vot.votos_abs,
                    ronda_numero: vot.ronda_numero || 1,
                    resultado_final: vot.resultado_final || (vot.estado === 'Abierta' ? 'En Votación' : p.estado)
                } : null
            };
        });

        const esAprobada = (p) => {
            const est = normalizar(p.estado);
            const resVot = normalizar(p.votacion?.resultado_final);
            return est === 'aprobado' || est === 'aprobada' || est === 'aceptada' ||
                   resVot === 'aprobado' || resVot === 'aprobada' || resVot === 'aceptada';
        };

        const esArchivadaONegada = (p) => {
            const est = normalizar(p.estado);
            const resVot = normalizar(p.votacion?.resultado_final);
            return est === 'negado' || est === 'negada' || est === 'rechazado' || est === 'rechazada' ||
                   est === 'archivado' || est === 'archivada' ||
                   resVot === 'negado' || resVot === 'negada' || resVot === 'rechazado' ||
                   resVot === 'rechazada' || resVot === 'archivada_abstencion';
        };

        const aprobadas = todas.filter(esAprobada);
        const negadas = todas.filter((p) => !esAprobada(p) && esArchivadaONegada(p));
        const en_tramite = todas.filter((p) => !esAprobada(p) && !esArchivadaONegada(p));

        const conteoAutores = new Map();
        for (const item of todas) {
            const autorKey = (item.autor || 'Mesa Directiva').trim();
            const prev = conteoAutores.get(autorKey) || { autor: autorKey, iniciativas_radicadas: 0, total_aprobadas: 0 };
            prev.iniciativas_radicadas += 1;
            if (esAprobada(item)) prev.total_aprobadas += 1;
            conteoAutores.set(autorKey, prev);
        }

        const cuadro_honor = Array.from(conteoAutores.values())
            .sort((a, b) => b.total_aprobadas - a.total_aprobadas || b.iniciativas_radicadas - a.iniciativas_radicadas || a.autor.localeCompare(b.autor, 'es'));

        res.json({
            total_iniciativas: todas.length,
            total_aprobadas: aprobadas.length,
            total_en_tramite: en_tramite.length,
            total_archivadas: negadas.length,
            aprobadas,
            negadas,
            archivadas: negadas,
            en_tramite,
            todas,
            proposiciones: todas,
            cuadro_honor,
            ranking: cuadro_honor
        });
    } catch (err) {
        console.error('Error en balance legislativo:', err);
        res.status(500).json({ error: err.message });
    }
}

app.get('/api/reporte/iniciativas-aprobadas', obtenerBalanceLegislativoHandler);
app.get('/api/reportes/balance-legislativo', obtenerBalanceLegislativoHandler);

// =====================================================================
// 6B. ASISTENTE DE INTELIGENCIA ARTIFICIAL (CONCEPTOS, REGLAMENTO Y USO)
// =====================================================================
function respuestaReglamentariaLocal(pregunta) {
    const q = normalizar(pregunta);

    if (q.includes('replica')) {
        return '📌 **Moción de Réplica (2 min):** Se solicita cuando un concejal o su bancada son aludidos personalmente o se tergiversan sus palabras durante el debate. Permite responder de inmediato para aclarar la alusión.';
    }
    if (q.includes('suficiente ilustracion')) {
        return '📌 **Moción de Suficiente Ilustración:** Se presenta cuando un tema ya ha sido ampliamente debatido y se solicita a la Presidencia cerrar la discusión para pasar directamente a la votación.';
    }
    if (q.includes('mocion de orden') || (q.includes('orden') && q.includes('mocion'))) {
        return '📌 **Moción de Orden:** Sirve para reclamar el cumplimiento estricto del Reglamento Interno, pedir que el orador se ciña al tema en debate o corregir una falla en el trámite de la sesión.';
    }
    if (q.includes('mocion') || q.includes('para que sirven')) {
        return '⚡ **¿Para qué sirven las Mociones?**\nSon instrumentos reglamentarios que interrumpen de inmediato el debate para garantizar el orden y el derecho de defensa:\n• **Réplica:** Responder a alusiones personales o de bancada.\n• **Orden:** Exigir cumplimiento del reglamento o del tema.\n• **Suficiente Ilustración:** Pedir cerrar el debate y votar.';
    }
    if (q.includes('quorum')) {
        return '🏛️ **¿Qué es el Quórum?**\nEs el número mínimo de concejales presentes requerido para actuar:\n• **Quórum Deliberatorio (1/4 parte):** Permite abrir sesión y debatir.\n• **Quórum Decisorio (Mayoría simple: mitad + 1):** Requerido para aprobar proposiciones, mociones o proyectos.';
    }
    if (q.includes('proposicion') || q.includes('acuerdo') || q.includes('radicar')) {
        return '📄 **Proposiciones:**\nUna **Proposición** es una iniciativa escrita que se somete a consideración de la corporación (citaciones, solicitudes, modificaciones o declaraciones). La Secretaría General la radica en la pestaña **Proposiciones**.';
    }
    if (q.includes('bancada') || q.includes('comision')) {
        return '👥 **Bancadas y Comisiones:**\n• **Bancadas:** Agrupación política de concejales (Gobierno, Oposición, Independientes) con derecho a vocería.\n• **Comisiones Permanentes (Primera y Segunda):** Estudian y dan primer debate a los proyectos según su materia antes de pasar a Plenaria.';
    }
    if (q.includes('palabra') || q.includes('turno')) {
        return '🎙️ **Uso de la Palabra:**\nSe solicita en la pestaña **Uso de la Palabra y Mociones** por orden estricto de llegada para presentar mociones o sustentar proposiciones.';
    }
    if (q.includes('votar') || q.includes('votacion') || q.includes('empate')) {
        return '🗳️ **Votación Nominal:**\nCada concejal emite un único voto (**SÍ**, **NO** o **ABSTENCIÓN**). Gana la mayoría simple. Si hay **empate**, el reglamento ordena repetir la votación una segunda vez; si persiste el empate, la iniciativa se archiva.';
    }

    return '🏛️ **Asistente Parlamentario:** Puedo ayudarte con el uso de la plataforma o explicarte conceptos del Concejo Municipal (tipos de mociones, quórum deliberatorio/decisorio, proposiciones, acuerdos, bancadas, comisiones y reglas de votación). ¿Qué tema deseas consultar?';
}

async function asistenteAyudaHandler(req, res) {
    try {
        const pregunta = (req.body?.pregunta || req.body?.mensaje || '').trim();
        const { rol, historial } = req.body || {};
        if (!pregunta) {
            return res.status(400).json({ error: 'Escribe una pregunta para el asistente.' });
        }

        if (!(process.env.GEMINI_API_KEY || '').trim()) {
            return res.json({ respuesta: respuestaReglamentariaLocal(pregunta) });
        }

        const rolNormalizado = rol === 'admin' ? 'Administrador / Secretaría General' : 'Honorable Concejal';

        const systemInstruction = `
Eres el Asistente Parlamentario y Técnico oficial del Concejo Municipal de Ibagué (Modelo Concejo - Fundación Creer y Merecer, Ley 136 de 1994 y Reglamento Interno del Concejo).

Cumples DOS funciones principales:
1. **Asesoría Conceptual y Parlamentaria:** Explicas con claridad jurídica y pedagógica conceptos como:
  - Quórum deliberatorio (1/4 parte para abrir y debatir) y quórum decisorio (mitad más uno para decidir).
  - Tipos de mociones: Moción de Réplica (alusión personal/bancada), Moción de Orden (cumplimiento del reglamento/tema) y Moción de Suficiente Ilustración (cerrar debate y votar).
  - Diferencia entre Proposición, Proyecto de Acuerdo, Ponencia y Constancia.
  - Funcionamiento de Comisiones Permanentes (Primera y Segunda), Plenaria, Mesa Directiva, Bancadas y Ley de Bancadas.
  - Reglas de votación nominal, mayorías y desempate en dos rondas.
2. **Guía de la Plataforma:** Explicas cómo usar las 6 secciones (1. Quórum, 2. Proposiciones, 3. Uso de la Palabra y Mociones, 4. Votación, 5. Comisiones, 6. Curules).

Reglas de respuesta:
- Ten en cuenta el historial reciente de la conversación si el usuario hace preguntas de seguimiento (ej. "¿para qué sirven?", "¿cuánto tiempo dura?", "dame un ejemplo").
- Usa viñetas claras, negritas en conceptos clave y párrafos cortos fáciles de leer en pantalla móvil o escritorio.
- Usuario actual: ${rolNormalizado}. Responde siempre en español.
`;

        const contextoHistorial = Array.isArray(historial) && historial.length > 0
            ? historial.slice(-6).map(m => `${(m.emisor === 'user' || m.role === 'user') ? 'Usuario' : 'Asistente'}: ${m.texto || m.text || ''}`).join('\n') + `\nUsuario: ${pregunta}`
            : pregunta;

        const textoRespuesta = await consultarGemini({
            contents: contextoHistorial,
            systemInstruction,
            temperature: 0.35
        });

        res.json({ respuesta: textoRespuesta || respuestaReglamentariaLocal(pregunta) });
    } catch (err) {
        console.error('Error en asistente IA:', err);
        res.json({ respuesta: respuestaReglamentariaLocal(req.body?.pregunta || req.body?.mensaje || '') });
    }
}

app.post('/api/ia/ayuda', asistenteAyudaHandler);
app.post('/api/ia/asistente', asistenteAyudaHandler);
app.post('/api/asistente-ia/chat', asistenteAyudaHandler);

async function proposicionDesdeFotoIAHandler(req, res) {
    try {
        const apiKey = (process.env.GEMINI_API_KEY || '').trim();
        if (!apiKey) {
            return res.status(503).json({
                error: 'Para usar la transcripción de imágenes con IA debes configurar GEMINI_API_KEY en el servidor.'
            });
        }

        const body = req.body || {};
        const imagenRaw =
            body.imagen_base64 ||
            body.imagen ||
            body.image ||
            body.archivo_contenido ||
            body.archivo_base64 ||
            body.fileBase64 ||
            '';

        if (typeof imagenRaw !== 'string' || !imagenRaw.trim()) {
            return res.status(400).json({
                error: 'No se recibió ninguna imagen válida para transcribir.'
            });
        }

        const trimImg = imagenRaw.trim();
        const base64Limpio = trimImg.includes(',') ? trimImg.split(',')[1].trim() : trimImg;

        let mimeFinal = (
            body.mime_type ||
            body.mimeType ||
            body.archivo_tipo ||
            body.tipo_archivo ||
            ''
        ).toString().trim();

        if (!mimeFinal && trimImg.startsWith('data:')) {
            const matchMime = trimImg.match(/^data:([^;]+);base64,/i);
            if (matchMime) mimeFinal = matchMime[1];
        }
        if (!mimeFinal) mimeFinal = 'image/jpeg';

        const promptExtraccion = `
Transcribe fielmente el texto de esta imagen de proposición o documento parlamentario y redacta una versión clara y formal en español, corrigiendo errores ortográficos menores o de escritura a mano sin alterar el sentido original.
Responde ÚNICAMENTE con un objeto JSON válido con estas claves exactas:
{
  "titulo": "Título conciso y formal",
  "descripcion": "Texto completo transcrito y organizado",
  "autor_detectado": "Nombre del autor si aparece o null"
}
`;

        const respuestaTexto = await consultarGemini({
            contents: [
                {
                    inlineData: {
                        mimeType: mimeFinal,
                        data: base64Limpio
                    }
                },
                promptExtraccion
            ],
            temperature: 0.2
        });

        const datosIA = parsearJsonSeguro(respuestaTexto) || {
            titulo: 'Proposición transcrita desde imagen',
            descripcion: (respuestaTexto || '').trim(),
            autor_detectado: null
        };

        const tituloFinal = (datosIA.titulo || 'Proposición transcrita desde imagen').toString().trim();
        const descripcionFinal = (datosIA.descripcion || '').toString().trim();

        const autorInput = body.autor || body.autor_manual || body.ponente;
        const autorFinal = (autorInput && String(autorInput).trim())
            ? String(autorInput).trim()
            : (datosIA.autor_detectado && String(datosIA.autor_detectado).trim() && normalizar(datosIA.autor_detectado) !== 'null')
                ? String(datosIA.autor_detectado).trim()
                : (req.admin?.nombre_admin || 'Mesa Directiva');

        const codigoInterno = await generarCodigoInterno('Proposición');
        const rawCom = body.id_comision_asignada ?? body.id_comision ?? body.comision_id;
        const comId = parseEnteroPositivo(rawCom);
        const rawVis = body.visible_publico ?? body.es_publico ?? body.publico;
        const esPublico = rawVis !== false && rawVis !== 'false';
        const dataUrlFinal = trimImg.startsWith('data:')
            ? trimImg
            : `data:${mimeFinal};base64,${base64Limpio}`;

        const inserted = await pool.query(`
            INSERT INTO proyectos (
                codigo_radicado, titulo, descripcion, autor, id_autor,
                id_comision_asignada, tipo_documento, estado, visible_publico,
                archivo_nombre, archivo_tipo, archivo_contenido
            )
            VALUES ($1, $2, $3, $4, NULL, $5, 'Proposición', 'Radicado', $6, $7, $8, $9)
            RETURNING *
        `, [
            codigoInterno,
            tituloFinal,
            descripcionFinal,
            autorFinal,
            comId,
            esPublico,
            `transcripcion-ia.${mimeFinal.includes('png') ? 'png' : 'jpg'}`,
            mimeFinal,
            dataUrlFinal
        ]);

        const fila = inserted.rows[0];
        res.status(201).json({
            ...fila,
            archivo_url: fila.archivo_contenido,
            es_publico: fila.visible_publico,
            proyecto: fila,
            extraccion: datosIA
        });
        emitirEventoTiempoReal('proyectos');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        console.error('❌ Error en transcripción de imagen con IA:', err);
        res.status(500).json({
            error: err.message || 'No se pudo transcribir la imagen con la IA.'
        });
    }
}

app.post('/api/ia/proposicion-desde-foto', verificarAdmin, proposicionDesdeFotoIAHandler);
app.post('/api/proyectos/desde-foto-ia', verificarAdmin, proposicionDesdeFotoIAHandler);

// =====================================================================
// 7. SISTEMA DE VOTACIÓN NOMINAL, CRONÓMETRO DE URNA Y VEREDICTO
// =====================================================================
async function evaluarYCerrarSiExpiro(votacion) {
    if (!votacion || votacion.estado !== 'Abierta') {
        return { ...votacion, ronda: votacion?.ronda_numero || 1, segundos_restantes: 0 };
    }

    const apertura = new Date(votacion.fecha_apertura).getTime();
    const duracion = parseInt(votacion.duracion_seg, 10) || 120;
    const transcurridos = Math.floor((Date.now() - apertura) / 1000);
    const restantes = Math.max(0, duracion - transcurridos);

    if (restantes > 0) {
        return { ...votacion, ronda: votacion.ronda_numero || 1, segundos_restantes: restantes };
    }

    const cerrada = await dictaminarYCerrarVotacion(votacion.id_votacion);
    const finalVot = cerrada || votacion;
    return { ...finalVot, ronda: finalVot.ronda_numero || 1, segundos_restantes: 0 };
}

async function dictaminarYCerrarVotacion(id_votacion) {
    const idNum = parseEnteroPositivo(id_votacion);
    if (!idNum) return null;

    if (cierresEnProceso.has(idNum)) {
        const yaCerrada = await pool.query('SELECT * FROM votaciones WHERE id_votacion = $1', [idNum]);
        return yaCerrada.rows[0] || null;
    }
    cierresEnProceso.add(idNum);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const votRes = await client.query('SELECT * FROM votaciones WHERE id_votacion = $1 FOR UPDATE', [idNum]);
        if (votRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return null;
        }
        const vot = votRes.rows[0];
        if (vot.estado === 'Cerrada') {
            await client.query('COMMIT');
            return vot;
        }

        const votosRes = await client.query('SELECT UPPER(TRIM(opcion)) AS opcion FROM votos WHERE id_votacion = $1', [idNum]);
        const si = votosRes.rows.filter(v => v.opcion === 'SI').length;
        const no = votosRes.rows.filter(v => v.opcion === 'NO').length;
        const abs = votosRes.rows.filter(v => v.opcion === 'ABSTENCION').length;
        const ronda = parseInt(vot.ronda_numero, 10) || 1;

        let resultado_final = 'NEGADO';
        let mensaje_veredicto = `Resultado final: ${no} votos por el NO frente a ${si} por el SÍ (${abs} abstenciones). Iniciativa NEGADA / ARCHIVADA.`;
        let nuevoEstadoProyecto = 'Negado';

        if (si > no && si > abs) {
            resultado_final = 'APROBADO';
            mensaje_veredicto = `Resultado final: ${si} votos por el SÍ frente a ${no} por el NO (${abs} abstenciones). Iniciativa APROBADA por mayoría.`;
            nuevoEstadoProyecto = 'Aprobado';
        } else if (no > si && no >= abs) {
            resultado_final = 'NEGADO';
            mensaje_veredicto = `Resultado final: ${no} votos por el NO frente a ${si} por el SÍ (${abs} abstenciones). Iniciativa NEGADA por mayoría.`;
            nuevoEstadoProyecto = 'Negado';
        } else if (abs > si && abs > no) {
            resultado_final = 'NEGADO';
            mensaje_veredicto = `Resultado final: Prevaleció la ABSTENCIÓN (${abs} votos) sobre el SÍ (${si}) y el NO (${no}). La iniciativa no alcanzó mayoría y queda NEGADA.`;
            nuevoEstadoProyecto = 'Negado';
        } else if (si === no) {
            if (ronda < 2) {
                resultado_final = 'EMPATE';
                mensaje_veredicto = `EMPATE EN PRIMERA RONDA (${si} SÍ vs. ${no} NO, ${abs} abstenciones). De acuerdo con el reglamento, debe repetirse la votación.`;
                nuevoEstadoProyecto = 'Empatado';
            } else {
                resultado_final = 'NEGADO';
                mensaje_veredicto = `SEGUNDO EMPATE CONSECUTIVO (${si} SÍ vs. ${no} NO, ${abs} abstenciones). La iniciativa queda definitivamente NEGADA.`;
                nuevoEstadoProyecto = 'Negado';
            }
        }

        const updated = await client.query(`
            UPDATE votaciones
            SET estado = 'Cerrada',
                fecha_cierre = $1,
                resultado_final = $2,
                mensaje_veredicto = $3
            WHERE id_votacion = $4 AND estado = 'Abierta'
            RETURNING *
        `, [new Date().toISOString(), resultado_final, mensaje_veredicto, idNum]);

        if (updated.rows.length > 0) {
            if (vot.id_proyecto && nuevoEstadoProyecto) {
                await client.query('UPDATE proyectos SET estado = $1 WHERE id_proyecto = $2', [nuevoEstadoProyecto, vot.id_proyecto]);
            }
            await client.query('COMMIT');
            if (vot.id_proyecto && nuevoEstadoProyecto) {
                emitirEventoTiempoReal('proyectos');
            }
            emitirEventoTiempoReal('votaciones');
            emitirEventoTiempoReal('acta');
            return updated.rows[0];
        }

        await client.query('COMMIT');
        const fallback = await pool.query('SELECT * FROM votaciones WHERE id_votacion = $1', [idNum]);
        return fallback.rows[0];
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
        cierresEnProceso.delete(idNum);
    }
}

app.get('/api/votaciones', async (req, res) => {
    try {
        const idSes = parseEnteroPositivo(req.query.id_sesion);
        const result = idSes
            ? await pool.query(`
                SELECT v.*,
                       p.codigo_radicado,
                       p.tipo_documento,
                       p.codigo_radicado AS proyecto_codigo,
                       p.tipo_documento AS proyecto_tipo
                FROM votaciones v
                LEFT JOIN proyectos p ON v.id_proyecto = p.id_proyecto
                WHERE v.id_sesion = $1 OR v.id_sesion IS NULL
                ORDER BY v.id_votacion DESC
            `, [idSes])
            : await pool.query(`
                SELECT v.*,
                       p.codigo_radicado,
                       p.tipo_documento,
                       p.codigo_radicado AS proyecto_codigo,
                       p.tipo_documento AS proyecto_tipo
                FROM votaciones v
                LEFT JOIN proyectos p ON v.id_proyecto = p.id_proyecto
                ORDER BY v.id_votacion DESC
            `);

        const procesadas = [];
        for (const v of result.rows) {
            procesadas.push(await evaluarYCerrarSiExpiro(v));
        }
        res.json(procesadas);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/votaciones', verificarAdmin, async (req, res) => {
    try {
        const { id_sesion, id_proyecto, titulo, asunto, descripcion, ambito, duracion_seg, duracion_segundos } = req.body || {};
        const proyId = parseEnteroPositivo(id_proyecto);
        const sesId = parseEnteroPositivo(id_sesion);
        const duracionRaw = parseInt(duracion_seg || duracion_segundos, 10);
        const duracion = Number.isFinite(duracionRaw) && duracionRaw > 0 ? duracionRaw : 120;

        let tituloFinal = (titulo || asunto || '').toString().trim();
        if (!tituloFinal && proyId) {
            const pRes = await pool.query('SELECT titulo, codigo_radicado FROM proyectos WHERE id_proyecto = $1', [proyId]);
            if (pRes.rows.length > 0) {
                tituloFinal = `${pRes.rows[0].codigo_radicado ? pRes.rows[0].codigo_radicado + ' - ' : ''}${pRes.rows[0].titulo}`;
            }
        }
        if (!tituloFinal) {
            return res.status(400).json({ error: 'Debe seleccionar una proposición o escribir el asunto a someter a votación.' });
        }

        const ahoraISO = new Date().toISOString();

        const inserted = await pool.query(`
            INSERT INTO votaciones (id_sesion, id_proyecto, titulo, descripcion, ambito, duracion_seg, fecha_apertura, estado, ronda_numero)
            VALUES ($1, $2, $3, $4, $5, $6, $7, 'Abierta', 1)
            RETURNING *
        `, [sesId, proyId, tituloFinal, (descripcion || '').trim(), ambito || 'Plenaria', duracion, ahoraISO]);

        if (proyId) {
            await pool.query("UPDATE proyectos SET estado = 'En Debate' WHERE id_proyecto = $1", [proyId]);
            emitirEventoTiempoReal('proyectos');
        }

        res.status(201).json({ ...inserted.rows[0], ronda: 1, segundos_restantes: duracion });
        emitirEventoTiempoReal('votaciones');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

async function obtenerDetalleVotacionHandler(req, res) {
    try {
        const idVot = parseEnteroPositivo(req.params.id);
        if (!idVot) {
            return res.status(400).json({ error: 'ID de votación no válido.' });
        }

        const votRes = await pool.query(`
            SELECT v.*,
                   p.codigo_radicado,
                   p.tipo_documento,
                   p.codigo_radicado AS proyecto_codigo,
                   p.tipo_documento AS proyecto_tipo
            FROM votaciones v
            LEFT JOIN proyectos p ON v.id_proyecto = p.id_proyecto
            WHERE v.id_votacion = $1
        `, [idVot]);

        if (votRes.rows.length === 0) {
            return res.status(404).json({ error: 'Votación no encontrada.' });
        }

        const votacionActualizada = await evaluarYCerrarSiExpiro(votRes.rows[0]);

        const votosRes = await pool.query(`
            SELECT DISTINCT ON (vo.id_integrante)
                   vo.id_voto, vo.id_votacion, vo.id_integrante,
                   UPPER(TRIM(vo.opcion)) AS opcion,
                   UPPER(TRIM(vo.opcion)) AS voto,
                   vo.fecha_voto,
                   COALESCE(i.nombre_completo, 'Concejal #' || vo.id_integrante) AS nombre_completo,
                   COALESCE(i.nombre_completo, 'Concejal #' || vo.id_integrante) AS concejal,
                   i.id_bancada,
                   i.id_comision,
                   COALESCE(b.nombre, 'Independientes') AS bancada,
                   COALESCE(b.nombre, 'Independientes') AS nombre_bancada,
                   COALESCE(c.nombre, 'Sin Comisión') AS comision,
                   COALESCE(c.nombre, 'Sin Comisión') AS nombre_comision
            FROM votos vo
            LEFT JOIN integrantes i ON vo.id_integrante = i.id_integrante
            LEFT JOIN bancadas b ON i.id_bancada = b.id_bancada
            LEFT JOIN comisiones c ON i.id_comision = c.id_comision
            WHERE vo.id_votacion = $1
            ORDER BY vo.id_integrante, vo.fecha_voto ASC
        `, [idVot]);

        const votos = votosRes.rows;
        const si = votos.filter(v => v.opcion === 'SI').length;
        const no = votos.filter(v => v.opcion === 'NO').length;
        const abs = votos.filter(v => v.opcion === 'ABSTENCION').length;

        const conteoObj = {
            SI: si,
            NO: no,
            ABSTENCION: abs,
            TOTAL: votos.length,
            total: votos.length
        };

        res.json({
            votacion: {
                ...votacionActualizada,
                ronda: votacionActualizada.ronda_numero || 1,
                resultado_oficial: votacionActualizada.resultado_final || null
            },
            votos,
            conteo: conteoObj,
            resumen: conteoObj
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
}

app.get('/api/votaciones/:id', obtenerDetalleVotacionHandler);
app.get('/api/votaciones/:id/votos', obtenerDetalleVotacionHandler);
app.get('/api/votaciones/:id/detalle', obtenerDetalleVotacionHandler);

app.post('/api/votaciones/:id/votar', verificarConcejal, async (req, res) => {
    try {
        const idVot = parseEnteroPositivo(req.params.id);
        if (!idVot) {
            return res.status(400).json({ error: 'No hay ninguna votación activa seleccionada.' });
        }

        const rawOpcion = normalizar(req.body?.opcion || req.body?.voto || '');
        let opcionNormalizada = null;
        if (rawOpcion === 'si' || rawOpcion === 'positivo' || rawOpcion === 'a favor') opcionNormalizada = 'SI';
        else if (rawOpcion === 'no' || rawOpcion === 'negativo' || rawOpcion === 'en contra') opcionNormalizada = 'NO';
        else if (rawOpcion.startsWith('abstencion') || rawOpcion === 'impedimento') opcionNormalizada = 'ABSTENCION';

        if (!opcionNormalizada) {
            return res.status(400).json({ error: 'Opción de voto no válida.' });
        }

        const votRes = await pool.query('SELECT * FROM votaciones WHERE id_votacion = $1', [idVot]);
        if (votRes.rows.length === 0) {
            return res.status(404).json({ error: 'La votación no existe.' });
        }

        const votActual = await evaluarYCerrarSiExpiro(votRes.rows[0]);
        if (votActual.estado !== 'Abierta') {
            return res.status(400).json({ error: 'La urna de votación ya se encuentra cerrada.' });
        }

        const id_integrante = req.concejal.id_integrante;

        if (votActual.ambito === 'Comisión Primera' && Number(req.concejal.id_comision) !== 1) {
            return res.status(403).json({ error: 'Esta votación es exclusiva de la Comisión Primera.' });
        }
        if (votActual.ambito === 'Comisión Segunda' && Number(req.concejal.id_comision) !== 2) {
            return res.status(403).json({ error: 'Esta votación es exclusiva de la Comisión Segunda.' });
        }

        const yaVoto = await pool.query(
            'SELECT id_voto FROM votos WHERE id_votacion = $1 AND id_integrante = $2',
            [idVot, id_integrante]
        );

        if (yaVoto.rows.length > 0) {
            return res.status(400).json({ error: 'Su curul ya depositó su único voto definitivo en esta urna.' });
        }

        await pool.query(
            `INSERT INTO votos (id_votacion, id_integrante, opcion)
             VALUES ($1, $2, $3)`,
            [idVot, id_integrante, opcionNormalizada]
        );

        res.status(201).json({ ok: true, opcion: opcionNormalizada });
        emitirEventoTiempoReal('votos');
        emitirEventoTiempoReal('votaciones');
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'Su curul ya depositó su único voto definitivo en esta urna.' });
        }
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/votaciones/:id/estado', verificarAdmin, async (req, res) => {
    try {
        const idVot = parseEnteroPositivo(req.params.id);
        if (!idVot) {
            return res.status(400).json({ error: 'ID de votación no válido.' });
        }
        const { estado } = req.body || {};
        if (estado === 'Cerrada') {
            const cerrada = await dictaminarYCerrarVotacion(idVot);
            if (!cerrada) {
                return res.status(404).json({ error: 'Votación no encontrada.' });
            }
        } else {
            const upd = await pool.query(`
                UPDATE votaciones
                SET estado = 'Abierta', fecha_apertura = $1, fecha_cierre = NULL, resultado_final = NULL, mensaje_veredicto = NULL
                WHERE id_votacion = $2
                RETURNING id_votacion
            `, [new Date().toISOString(), idVot]);
            if (upd.rows.length === 0) {
                return res.status(404).json({ error: 'Votación no encontrada.' });
            }
            emitirEventoTiempoReal('votaciones');
            emitirEventoTiempoReal('acta');
        }
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/votaciones/:id/repetir', verificarAdmin, async (req, res) => {
    try {
        const idVot = parseEnteroPositivo(req.params.id);
        if (!idVot) {
            return res.status(400).json({ error: 'ID de votación no válido.' });
        }
        const duracionRaw = parseInt(req.body?.duracion_seg || req.body?.duracion_segundos, 10);
        const duracion = Number.isFinite(duracionRaw) && duracionRaw > 0 ? duracionRaw : 120;

        await pool.query('DELETE FROM votos WHERE id_votacion = $1', [idVot]);
        const updated = await pool.query(`
            UPDATE votaciones
            SET estado = 'Abierta',
                ronda_numero = COALESCE(ronda_numero, 1) + 1,
                duracion_seg = $1,
                fecha_apertura = $2,
                fecha_cierre = NULL,
                resultado_final = NULL,
                mensaje_veredicto = NULL
            WHERE id_votacion = $3
            RETURNING *
        `, [duracion, new Date().toISOString(), idVot]);

        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Votación no encontrada.' });
        }

        const fila = updated.rows[0];
        res.json({ ok: true, ...fila, ronda: fila.ronda_numero || 2 });
        emitirEventoTiempoReal('votaciones');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/votaciones/:id', verificarAdmin, async (req, res) => {
    try {
        const idVot = parseEnteroPositivo(req.params.id);
        if (!idVot) {
            return res.status(400).json({ error: 'ID de votación no válido.' });
        }
        const del = await pool.query('DELETE FROM votaciones WHERE id_votacion = $1 RETURNING id_votacion', [idVot]);
        if (del.rows.length === 0) {
            return res.status(404).json({ error: 'Votación no encontrada.' });
        }
        res.json({ ok: true });
        emitirEventoTiempoReal('votaciones');
        emitirEventoTiempoReal('acta');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =====================================================================
// MANEJO GLOBAL DE ERRORES DE PAYLOAD / JSON PARA EVITAR RESPUESTAS HTML
// =====================================================================
app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
        return res.status(413).json({
            error: 'El archivo adjunto supera el tamaño máximo permitido (150 MB). Comprímelo o divídelo antes de radicar.'
        });
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({
            error: 'La carga del documento se interrumpió antes de completarse. Verifica tu conexión e intenta de nuevo.'
        });
    }
    next(err);
});

// =====================================================================
// SERVIR FRONTEND (PUBLIC/INDEX.HTML O INDEX.HTML EN RAÍZ)
// =====================================================================
app.get('/', (req, res) => {
    const rutaPublic = path.join(__dirname, 'public', 'index.html');
    const rutaRaiz = path.join(__dirname, 'index.html');
    if (fs.existsSync(rutaPublic)) {
        return res.sendFile(rutaPublic);
    }
    if (fs.existsSync(rutaRaiz)) {
        return res.sendFile(rutaRaiz);
    }
    res.status(404).send('No se encontró index.html');
});

// =====================================================================
// INICIAR SERVIDOR Y APAGADO ORDENADO
// =====================================================================
let serverInstance = null;

inicializarBaseDatos().then(() => {
    serverInstance = app.listen(PORT, () => {
        console.log(`🏛️  Servidor del Concejo Municipal de Ibagué corriendo en puerto ${PORT}`);
        console.log(`🔑 Clave Admin: ${CLAVE_ADMIN} | 🔑 Clave Concejal: ${CLAVE_CONCEJAL}`);
    });
});

async function apagarOrdenadamente(signal) {
    console.log(`\n🛑 Recibida señal ${signal}, cerrando servidor...`);
    clientesSSE.forEach((res) => {
        try { res.end(); } catch (_) {}
    });
    clientesSSE.clear();

    if (serverInstance) {
        await new Promise((resolve) => serverInstance.close(resolve));
    }
    await pool.end().catch(() => {});
    process.exit(0);
}

process.on('SIGTERM', () => apagarOrdenadamente('SIGTERM'));
process.on('SIGINT', () => apagarOrdenadamente('SIGINT'));