const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');
const excelJS = require('exceljs');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');

const app = express();
const port = 3000;

app.use(cors());

const COMPRESSIBLE_MIME_RE = /^(text\/(html|css|plain|javascript)|application\/(javascript|json|x-javascript)|image\/svg\+xml)/i;

// บีบอัด gzip อัตโนมัติสำหรับ HTML, CSS, JS, JSON และ SVG (ลดขนาดส่งผ่านเน็ต ~70-85%)
app.use((req, res, next) => {
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(acceptEnc) || req.method === 'HEAD') {
        return next();
    }

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    let gzipStream = null;
    let passthrough = false;
    let pendingChunks = [];
    let pendingSize = 0;

    const shouldCompress = () => {
        if (res.statusCode === 204 || res.statusCode === 304) return false;
        if (res.getHeader('Content-Encoding')) return false;
        const ct = String(res.getHeader('Content-Type') || '');
        return COMPRESSIBLE_MIME_RE.test(ct);
    };

    let endCallbacks = [];

    const startGzip = () => {
        res.removeHeader('Content-Length');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        gzipStream = zlib.createGzip({ level: zlib.constants.Z_DEFAULT_COMPRESSION });
        gzipStream.on('data', (chunk) => origWrite(chunk));
        gzipStream.on('drain', () => res.emit('drain'));
        gzipStream.on('end', () => {
            origEnd();
            const cbs = endCallbacks.splice(0);
            cbs.forEach(cb => { try { cb(); } catch (_) {} });
        });
        gzipStream.on('error', () => {
            origEnd();
        });
        for (const item of pendingChunks) {
            gzipStream.write(item.buf, item.enc);
        }
        pendingChunks = [];
    };

    res.write = function (chunk, encoding, callback) {
        if (passthrough) return origWrite(chunk, encoding, callback);
        if (typeof encoding === 'function') {
            callback = encoding;
            encoding = undefined;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding);
        if (gzipStream) {
            return gzipStream.write(buf, callback);
        }
        if (!shouldCompress()) {
            passthrough = true;
            for (const item of pendingChunks) origWrite(item.buf, item.enc);
            pendingChunks = [];
            return origWrite(buf, encoding, callback);
        }
        pendingChunks.push({ buf, enc: encoding });
        pendingSize += buf.length;
        if (pendingSize >= 1024) {
            startGzip();
            if (callback) callback();
            return true;
        }
        if (callback) callback();
        return true;
    };

    res.end = function (chunk, encoding, callback) {
        if (typeof chunk === 'function') {
            callback = chunk;
            chunk = undefined;
            encoding = undefined;
        } else if (typeof encoding === 'function') {
            callback = encoding;
            encoding = undefined;
        }
        if (passthrough) return origEnd(chunk, encoding, callback);
        if (chunk !== undefined && chunk !== null) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding);
            if (gzipStream) {
                if (callback) endCallbacks.push(callback);
                gzipStream.end(buf);
                return res;
            }
            pendingChunks.push({ buf, enc: encoding });
            pendingSize += buf.length;
        }
        if (gzipStream) {
            if (callback) endCallbacks.push(callback);
            gzipStream.end();
            return res;
        }
        if (shouldCompress() && pendingSize >= 1024) {
            if (callback) endCallbacks.push(callback);
            startGzip();
            gzipStream.end();
            return res;
        }
        for (const item of pendingChunks) origWrite(item.buf, item.enc);
        pendingChunks = [];
        return origEnd(callback);
    };

    next();
});

app.use(express.json());
app.use('/vendor', express.static(path.join(__dirname, 'public/vendor'), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/public', express.static(path.join(__dirname, 'public')));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'public/images/logo.png')));
app.get('/live-popular', (req, res) => res.sendFile(path.join(__dirname, 'public/live-popular.html')));
app.get('/tally', (req, res) => res.sendFile(path.join(__dirname, 'public/tally.html')));

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }
});

const dbConfig = {
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '123456', 
    database: process.env.DB_NAME || 'rmutk_freshy_2026',
    port: parseInt(process.env.DB_PORT || '3306'),
    ssl: process.env.DB_HOST ? { rejectUnauthorized: false } : false
};

const pool = mysql.createPool({
    ...dbConfig,
    waitForConnections: true,
    connectionLimit: 20,
    queueLimit: 0
});

const CATEGORIES = {
    miss: 'Miss',
    mister: 'Mister',
    queen: 'Miss Queen',
    congeniality: 'Miss Congeniality',
    jumbo: 'Miss Jumbo'
};

const ROUNDS_PRE = ['blackroom', 'grand'];

async function initDB() {
    // 1. ลองเชื่อมต่อเพื่อ CREATE DATABASE หากเป็นไปได้ (เช่นบน localhost)
    try {
        const rootConn = await mysql.createConnection({
            host: dbConfig.host,
            user: dbConfig.user,
            password: dbConfig.password,
            port: dbConfig.port,
            ssl: dbConfig.ssl
        });
        await rootConn.execute(`CREATE DATABASE IF NOT EXISTS \`${dbConfig.database}\``);
        await rootConn.end();
    } catch (e) {
        // บน Cloud Database (TiDB / Aiven / Render) database มักถูกสร้างไว้แล้ว หรือผู้ใช้ไม่มีสิทธิ์ root CREATE DATABASE
        console.log('ℹ️ Note on CREATE DATABASE (safe to ignore on cloud):', e.message);
    }

    // 2. เชื่อมต่อผ่าน Connection Pool โดยตรง เพื่อสร้างตารางและ Migration คอลัมน์ที่จำเป็น
    try {
        const connection = await pool.getConnection();
        try {
            await connection.execute(`
                CREATE TABLE IF NOT EXISTS contestants (
                    id VARCHAR(20) PRIMARY KEY,
                    name VARCHAR(100) NOT NULL,
                    nickname VARCHAR(50) DEFAULT '',
                    category VARCHAR(50) NOT NULL,
                    faculty VARCHAR(150) DEFAULT '',
                    image VARCHAR(255) DEFAULT 'default.jpg',
                    image_data LONGBLOB NULL,
                    image_type VARCHAR(50) DEFAULT 'image/jpeg',
                    status VARCHAR(20) DEFAULT 'active'
                )
            `);

            // Helper function ในการเพิ่มคอลัมน์ใหม่อย่างปลอดภัย (ข้ามได้ถ้ามีอยู่แล้ว)
            const safeAddColumn = async (table, colDef) => {
                try {
                    await connection.execute(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
                    console.log(`✅ Added column to ${table}: ${colDef}`);
                } catch (colErr) {
                    if (!colErr.message.includes('Duplicate column') && !colErr.message.includes('already exists')) {
                        console.warn(`⚠️ Migration note for ${table}:`, colErr.message);
                    }
                }
            };

            await safeAddColumn('contestants', "image_data LONGBLOB NULL");
            await safeAddColumn('contestants', "image_type VARCHAR(50) DEFAULT 'image/jpeg'");
            await safeAddColumn('contestants', "faculty VARCHAR(150) DEFAULT ''");
            await safeAddColumn('contestants', "nickname VARCHAR(50) DEFAULT ''");
            await safeAddColumn('contestants', "status VARCHAR(20) DEFAULT 'active'");

            const [scoreCols] = await connection.execute(`
                SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS 
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'scores'
            `);
            const colNames = scoreCols.map(c => c.COLUMN_NAME);

            if (colNames.length === 0) {
                await connection.execute(`
                    CREATE TABLE scores (
                        judge_id VARCHAR(20) NOT NULL,
                        contestant_id VARCHAR(20) NOT NULL,
                        round_id VARCHAR(30) NOT NULL,
                        score_c1 INT DEFAULT 0,
                        score_c2 INT DEFAULT 0,
                        score_c3 INT DEFAULT 0,
                        score_c4 INT DEFAULT 0,
                        score_c5 INT DEFAULT 0,
                        score_c6 INT DEFAULT 0,
                        total_score INT DEFAULT 0,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        PRIMARY KEY (judge_id, contestant_id, round_id)
                    )
                `);
            } else {
                await safeAddColumn('scores', "round_id VARCHAR(30) NOT NULL DEFAULT 'blackroom'");
                await safeAddColumn('scores', "score_c4 INT DEFAULT 0");
                await safeAddColumn('scores', "score_c5 INT DEFAULT 0");
                await safeAddColumn('scores', "score_c6 INT DEFAULT 0");
            }

            await connection.execute(`
                CREATE TABLE IF NOT EXISTS sessions (
                    role VARCHAR(50) NOT NULL,
                    token VARCHAR(100) NOT NULL,
                    last_seen BIGINT NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (role, token)
                )
            `);

            await connection.execute(`DROP TABLE IF EXISTS top5_finalists`);
            await connection.execute(`
                CREATE TABLE IF NOT EXISTS top5_finalists (
                    contestant_id VARCHAR(20) PRIMARY KEY,
                    category VARCHAR(50) NOT NULL,
                    pre_score INT DEFAULT 0,
                    speed_score INT DEFAULT 0,
                    qa_score INT DEFAULT 0,
                    avg_score DECIMAL(6,2) DEFAULT 0.00,
                    final_rank INT DEFAULT 0,
                    award VARCHAR(100) DEFAULT ''
                )
            `);

            // ย้ายเฉพาะคะแนน "รอบความสามารถพิเศษ (เกณฑ์ 5 ข้อ เต็ม 100)" ของ Miss Congeniality ที่อาจเคยบันทึกค้างใน round_id='blackroom' ไปเก็บแยกที่ round_id='congeniality'
            // ห้ามย้ายคะแนนรอบห้องดำจริง (เกณฑ์ 4 ข้อ เต็ม 40, score_c5 = 0)
            try {
                await connection.execute(`
                    INSERT IGNORE INTO scores (judge_id, contestant_id, round_id, score_c1, score_c2, score_c3, score_c4, score_c5, score_c6, total_score, updated_at)
                    SELECT s.judge_id, s.contestant_id, 'congeniality', s.score_c1, s.score_c2, s.score_c3, s.score_c4, s.score_c5, s.score_c6, s.total_score, s.updated_at
                    FROM scores s
                    INNER JOIN contestants c ON c.id = s.contestant_id
                    WHERE c.category = 'congeniality'
                      AND s.round_id = 'blackroom'
                      AND (s.score_c5 > 0 OR s.total_score > 40)
                `);
                await connection.execute(`
                    DELETE s FROM scores s
                    INNER JOIN contestants c ON c.id = s.contestant_id
                    WHERE c.category = 'congeniality'
                      AND s.round_id = 'blackroom'
                      AND (s.score_c5 > 0 OR s.total_score > 40)
                `);
            } catch (migErr) {
                console.warn('⚠️ Miss Con legacy score cleanup note:', migErr.message);
            }
            try {
                await connection.execute("UPDATE IGNORE scores SET judge_id = 'admin' WHERE round_id = 'popular' AND judge_id = 'staff'");
                await connection.execute("DELETE FROM scores WHERE round_id = 'popular' AND judge_id = 'staff'");
            } catch (migStaffErr) {}
        } finally {
            connection.release();
        }
    } catch (error) {
        console.error('❌ DB Init Error:', error.message);
    }
}
initDB();

const USERS = { 
    'admin': 'admin2026', 
    'admin2': 'admin2026', 
    'staff': 'staff2026',
    'judge1': '1111', 
    'judge2': '2222', 
    'judge3': '3333', 
    'judge4': '4444', 
    'judge5': '5555' 
};
const SESSION_TIMEOUT = 24 * 60 * 60 * 1000;
const activeSessions = {};
const adminSessions = {};

setInterval(async () => {
    const now = Date.now();
    for (const role in activeSessions) {
        if (now - activeSessions[role].lastSeen > SESSION_TIMEOUT) delete activeSessions[role];
    }
    for (const token in adminSessions) {
        if (now - adminSessions[token].lastSeen > SESSION_TIMEOUT) delete adminSessions[token];
    }
    try {
        await pool.execute('DELETE FROM sessions WHERE ? - last_seen > ?', [now, SESSION_TIMEOUT]);
    } catch (e) {}
}, 60 * 60 * 1000);

app.post('/api/login', async (req, res) => {
    const { role, password } = req.body;
    const isValid = USERS[role] && (
        USERS[role] === password || 
        (role === 'admin2' && password === 'admin2') ||
        (role === 'staff' && (password === 'staff2026' || password === '2026'))
    );
    if (!isValid) {
        return res.json({ success: false, message: 'รหัสผ่านไม่ถูกต้อง' });
    }

    const token = Math.random().toString(36).substring(2, 15) + Date.now().toString(36);
    const now = Date.now();
    const isAdmin = (role === 'admin' || role === 'admin2');

    if (isAdmin) adminSessions[token] = { lastSeen: now, role };
    else activeSessions[role] = { token, lastSeen: now };

    try {
        if (!isAdmin) await pool.execute('DELETE FROM sessions WHERE role = ?', [role]);
        await pool.execute('INSERT INTO sessions (role, token, last_seen) VALUES (?, ?, ?)', [role, token, now]);
    } catch (e) {}
    res.json({ success: true, token, role });
});

app.post('/api/ping', async (req, res) => {
    const { role, token } = req.body;
    if (!role || !token) return res.json({ success: false, reason: 'missing_params' });

    const now = Date.now();
    const isAdmin = (role === 'admin' || role === 'admin2');
    if (isAdmin) {
        if (adminSessions[token]) {
            adminSessions[token].lastSeen = now;
            return res.json({ success: true });
        }
    } else {
        if (activeSessions[role]) {
            if (activeSessions[role].token === token) {
                activeSessions[role].lastSeen = now;
                return res.json({ success: true });
            } else return res.json({ success: false, reason: 'superseded' });
        }
    }

    try {
        const [rows] = await pool.execute('SELECT * FROM sessions WHERE role = ? AND token = ?', [role, token]);
        if (rows.length > 0) {
            if (now - Number(rows[0].last_seen) < SESSION_TIMEOUT) {
                if (isAdmin) adminSessions[token] = { lastSeen: now, role };
                else activeSessions[role] = { token, lastSeen: now };
                return res.json({ success: true });
            }
        }
    } catch (e) {}
    res.json({ success: false, reason: 'expired' });
});

app.post('/api/logout', async (req, res) => {
    const { role, token } = req.body;
    const isAdmin = (role === 'admin' || role === 'admin2');
    if (isAdmin) delete adminSessions[token];
    else if (activeSessions[role] && activeSessions[role].token === token) delete activeSessions[role];
    try {
        await pool.execute('DELETE FROM sessions WHERE role = ? AND token = ?', [role, token]);
    } catch (e) {}
    res.json({ success: true });
});

let contestantsCache = { data: null, timestamp: 0 };
const CONTESTANTS_CACHE_TTL = 30000; // 30 วินาที

app.get('/api/contestants', async (req, res) => {
    try {
        const now = Date.now();
        if (contestantsCache.data && now - contestantsCache.timestamp < CONTESTANTS_CACHE_TTL) {
            return res.json(contestantsCache.data);
        }
        let rows;
        try {
            [rows] = await pool.execute(
                `SELECT id, name, nickname, category, faculty, image, COALESCE(status, 'active') AS status, IF(image_data IS NOT NULL, 1, 0) AS has_image 
                 FROM contestants 
                 ORDER BY FIELD(category, 'miss', 'mister', 'queen', 'congeniality', 'jumbo'), CAST(SUBSTRING(id, 2) AS UNSIGNED), id ASC`
            );
        } catch (queryErr) {
            if (queryErr.message.includes("Unknown column 'status'")) {
                try { await pool.execute("ALTER TABLE contestants ADD COLUMN status VARCHAR(20) DEFAULT 'active'"); } catch (e) {}
                [rows] = await pool.execute(
                    `SELECT id, name, nickname, category, faculty, image, 'active' AS status, IF(image_data IS NOT NULL, 1, 0) AS has_image 
                     FROM contestants 
                     ORDER BY FIELD(category, 'miss', 'mister', 'queen', 'congeniality', 'jumbo'), CAST(SUBSTRING(id, 2) AS UNSIGNED), id ASC`
                );
            } else {
                throw queryErr;
            }
        }
        contestantsCache = { data: rows, timestamp: now };
        res.json(rows);
    } catch (error) {
        console.error('❌ Error fetching contestants:', error.message);
        res.status(500).json({ error: 'Failed to fetch contestants', details: error.message });
    }
});

// เปลี่ยนสถานะผู้เข้าประกวด (ปกติ / สละสิทธิ์)
app.post('/api/contestants/:id/status', async (req, res) => {
    try {
        const { id } = req.params;
        const { status, role } = req.body;
        if (role === 'staff') {
            return res.status(403).json({ success: false, message: 'บัญชีสตาฟไม่มีสิทธิ์เปลี่ยนสถานะผู้เข้าประกวด' });
        }
        const targetStatus = status === 'resigned' ? 'resigned' : 'active';
        try {
            await pool.execute('UPDATE contestants SET status = ? WHERE id = ?', [targetStatus, id]);
        } catch (updateErr) {
            if (updateErr.message.includes("Unknown column 'status'")) {
                try { await pool.execute("ALTER TABLE contestants ADD COLUMN status VARCHAR(20) DEFAULT 'active'"); } catch (e) {}
                await pool.execute('UPDATE contestants SET status = ? WHERE id = ?', [targetStatus, id]);
            } else {
                throw updateErr;
            }
        }
        contestantsCache.timestamp = 0;
        summaryCache.timestamp = 0;
        res.json({ success: true, message: `เปลี่ยนสถานะเป็น ${targetStatus === 'resigned' ? 'สละสิทธิ์' : 'ปกติ'} เรียบร้อย`, status: targetStatus });
    } catch (error) {
        console.error('Error updating status:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// เพิ่ม / อัปเดตข้อมูลผู้เข้าประกวด
app.post('/api/contestants', upload.single('image'), async (req, res) => {
    try {
        const { id, name, nickname, category, faculty, status, role } = req.body;
        if (role === 'staff') {
            return res.status(403).json({ success: false, message: 'บัญชีสตาฟไม่มีสิทธิ์จัดการข้อมูลผู้เข้าประกวด' });
        }
        if (!id || !name || !category) {
            return res.status(400).json({ success: false, message: 'กรุณากรอกรหัส ชื่อ และหมวดหมู่' });
        }
        const cleanId = id.trim().toUpperCase();
        const cleanStatus = status === 'resigned' ? 'resigned' : 'active';

        const runSave = async () => {
            if (req.file && req.file.buffer) {
                await pool.execute(`
                    INSERT INTO contestants (id, name, nickname, category, faculty, image_data, image_type, status)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE 
                        name = VALUES(name),
                        nickname = VALUES(nickname),
                        category = VALUES(category),
                        faculty = VALUES(faculty),
                        image_data = VALUES(image_data),
                        image_type = VALUES(image_type),
                        status = VALUES(status)
                `, [cleanId, name, nickname || '', category, faculty || '', req.file.buffer, req.file.mimetype || 'image/jpeg', cleanStatus]);
            } else {
                await pool.execute(`
                    INSERT INTO contestants (id, name, nickname, category, faculty, status)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE 
                        name = VALUES(name),
                        nickname = VALUES(nickname),
                        category = VALUES(category),
                        faculty = VALUES(faculty),
                        status = VALUES(status)
                `, [cleanId, name, nickname || '', category, faculty || '', cleanStatus]);
            }
        };

        try {
            await runSave();
        } catch (saveErr) {
            if (saveErr.message.includes("Unknown column 'status'")) {
                try { await pool.execute("ALTER TABLE contestants ADD COLUMN status VARCHAR(20) DEFAULT 'active'"); } catch (e) {}
                await runSave();
            } else {
                throw saveErr;
            }
        }

        contestantsCache.timestamp = 0;
        contestantImageCache.delete(cleanId);
        summaryCache.timestamp = 0;
        res.json({ success: true, message: 'บันทึกข้อมูลผู้เข้าประกวดสำเร็จ' });
    } catch (error) {
        console.error('Error saving contestant:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Cache รูปผู้เข้าประกวดและรูป SVG ตัวแทนในหน่วยความจำ (จำกัดจำนวนเพื่อไม่ให้กิน RAM บน Render เกินจำเป็น)
const contestantImageCache = new Map();
const MAX_IMAGE_CACHE_ENTRIES = 35;

function setContestantImageCache(id, entry) {
    if (contestantImageCache.has(id)) {
        contestantImageCache.delete(id);
    } else if (contestantImageCache.size >= MAX_IMAGE_CACHE_ENTRIES) {
        const oldestKey = contestantImageCache.keys().next().value;
        contestantImageCache.delete(oldestKey);
    }
    contestantImageCache.set(id, entry);
}

function sendCachedImageResponse(req, res, type, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const etag = '"' + crypto.createHash('sha1').update(buf).digest('hex') + '"';
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
    }
    res.setHeader('Content-Type', type);
    return res.send(buf);
}

function generateContestantSvg(id) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500" viewBox="0 0 400 500">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0a1254"/>
      <stop offset="100%" stop-color="#111FA2"/>
    </linearGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#g)"/>
  <circle cx="200" cy="180" r="65" fill="#5478FF" opacity="0.3"/>
  <circle cx="200" cy="165" r="35" fill="#FFDE42" opacity="0.85"/>
  <path d="M140 270 Q200 215 260 270" fill="none" stroke="#FFDE42" stroke-width="8" stroke-linecap="round" opacity="0.85"/>
  <text x="50%" y="350" dominant-baseline="middle" text-anchor="middle" fill="#FFDE42" font-family="'Segoe UI', Roboto, sans-serif" font-weight="900" font-size="36" letter-spacing="2">${id}</text>
  <text x="50%" y="390" dominant-baseline="middle" text-anchor="middle" fill="#5478FF" font-family="'Segoe UI', Roboto, sans-serif" font-weight="bold" font-size="14" letter-spacing="1">RMUTK FRESHY</text>
</svg>`;
}

app.get('/api/contestants/:id/image', async (req, res) => {
    try {
        const { id } = req.params;
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');

        if (contestantImageCache.has(id)) {
            const cached = contestantImageCache.get(id);
            return sendCachedImageResponse(req, res, cached.type, cached.data);
        }

        const [rows] = await pool.execute('SELECT image_data, image_type, image FROM contestants WHERE id = ?', [id]);

        if (rows.length > 0 && rows[0].image_data) {
            const type = rows[0].image_type || 'image/jpeg';
            const entry = { type, data: rows[0].image_data };
            setContestantImageCache(id, entry);
            return sendCachedImageResponse(req, res, entry.type, entry.data);
        }
        if (rows.length > 0 && rows[0].image && rows[0].image !== 'default.jpg') {
            const localFile = path.join(__dirname, 'public/images/contestants', rows[0].image);
            if (fs.existsSync(localFile)) {
                return res.sendFile(localFile);
            }
        }

        const svg = generateContestantSvg(id);
        const entry = { type: 'image/svg+xml; charset=utf-8', data: svg };
        setContestantImageCache(id, entry);
        return sendCachedImageResponse(req, res, entry.type, entry.data);
    } catch (e) {
        const svg = generateContestantSvg(req.params.id || 'RMUTK');
        res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.send(svg);
    }
});

// ระบบจัดการสถานะจอเวทีประกาศผล Popular Vote (Stage Remote State)
let stageState = {
    category: 'winner', // 'winner', 'jumbo', 'queen', 'congeniality', 'mister', 'miss', 'all'
    revealed: false,
    confettiTrigger: 0,
    updatedAt: Date.now()
};

app.get('/api/stage-state', (req, res) => {
    res.setHeader('X-Stage-Version', String(stageState.updatedAt || 1));
    res.json(stageState);
});

app.post('/api/stage-state', (req, res) => {
    const { category, revealed, triggerConfetti } = req.body;
    if (category !== undefined) stageState.category = category;
    if (revealed !== undefined) stageState.revealed = Boolean(revealed);
    if (triggerConfetti) stageState.confettiTrigger = Date.now();
    stageState.updatedAt = Date.now();
    res.json({ success: true, stageState });
});

// Cache สำหรับคะแนนและผลสรุป
let scoresCache = { data: null, timestamp: 0, version: 1 };
let summaryCache = { data: null, timestamp: 0, version: 1 };
const CACHE_TTL = 15000; // 15 วินาที (หากไม่มีการบันทึกคะแนนใหม่ จะดึงจากแคชทันที)

app.get('/api/scores', async (req, res) => {
    try {
        res.setHeader('X-Scores-Version', String(scoresCache.version));
        const now = Date.now();
        if (scoresCache.data && now - scoresCache.timestamp < CACHE_TTL) {
            return res.json(scoresCache.data);
        }
        const [rows] = await pool.execute('SELECT * FROM scores');
        scoresCache = { data: rows, timestamp: now, version: scoresCache.version };
        res.json(rows);
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch scores' });
    }
});

app.get('/api/summary', async (req, res) => {
    try {
        res.setHeader('X-Summary-Version', String(summaryCache.version));
        const now = Date.now();
        if (summaryCache.data && now - summaryCache.timestamp < CACHE_TTL) {
            return res.json(summaryCache.data);
        }
        const summary = await calculateSummary();
        summaryCache = { data: summary, timestamp: now, version: summaryCache.version };
        res.json(summary);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// เมื่อมีการบันทึกคะแนน ให้เคลียร์ Cache ทันทีเพื่อให้ข้อมูลอัปเดต
app.post('/api/scores', async (req, res) => {
    const { judge_id, contestant_id, round_id, score_c1, score_c2, score_c3, score_c4, score_c5, score_c6, user_role } = req.body;
    
    if (!judge_id || !contestant_id || !round_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    // ตรวจสอบสิทธิ์บัญชีสตาฟ (staff): กรอกได้เฉพาะรอบ Popular Vote เท่านั้น
    const isStaff = (judge_id === 'staff' || user_role === 'staff');
    if (isStaff && round_id !== 'popular') {
        return res.status(403).json({ success: false, message: 'บัญชีสตาฟมีสิทธิ์กรอกคะแนนได้เฉพาะรอบ Popular Vote เท่านั้น' });
    }

    // ตรวจสอบสิทธิ์รอบ Popular Vote: ให้ได้เฉพาะแอดมินและสตาฟเท่านั้น (ไม่จำกัดเพดานคะแนน)
    if (round_id === 'popular') {
        if (judge_id !== 'admin' && judge_id !== 'admin2' && judge_id !== 'staff') {
            return res.status(403).json({ success: false, message: 'กรรมการไม่มีสิทธิ์กรอกคะแนน Popular Vote (เฉพาะแอดมินหรือสตาฟเท่านั้น)' });
        }
    }

    const c1 = Math.max(0, parseInt(score_c1) || 0);
    const c2 = Math.max(0, parseInt(score_c2) || 0);
    const c3 = Math.max(0, parseInt(score_c3) || 0);
    const c4 = Math.max(0, parseInt(score_c4) || 0);
    const c5 = Math.max(0, parseInt(score_c5) || 0);
    const c6 = Math.max(0, parseInt(score_c6) || 0);
    const total = (round_id === 'popular') ? (c1 + c2 + c3) : (c1 + c2 + c3 + c4 + c5 + c6);

    // สำหรับรอบ Popular Vote บันทึกภายใต้ judge_id 'admin' เสมอ เพื่อให้ฐานข้อมูลเป็นชุดเดียวกันทุกส่วน
    const targetJudgeId = (round_id === 'popular') ? 'admin' : judge_id;

    try {
        const query = `
            INSERT INTO scores (judge_id, contestant_id, round_id, score_c1, score_c2, score_c3, score_c4, score_c5, score_c6, total_score) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE 
                score_c1 = VALUES(score_c1),
                score_c2 = VALUES(score_c2),
                score_c3 = VALUES(score_c3),
                score_c4 = VALUES(score_c4),
                score_c5 = VALUES(score_c5),
                score_c6 = VALUES(score_c6),
                total_score = VALUES(total_score)
        `;
        await pool.execute(query, [targetJudgeId, contestant_id, round_id, c1, c2, c3, c4, c5, c6, total]);
        
        // เคลียร์ Cache เพื่อให้ API ดึงข้อมูลใหม่
        scoresCache.timestamp = 0;
        scoresCache.version++;
        summaryCache.timestamp = 0;
        summaryCache.version++;
        
        res.json({ success: true, message: 'บันทึกคะแนนสำเร็จ', total_score: total });
    } catch (error) {
        console.error('❌ Error saving score:', error.message);
        res.status(500).json({ success: false, error: 'Failed to save score' });
    }
});

// API สำหรับทีมงานนับคะแนนหน้าร้าน/จุดนับคะแนน (Staff Quick-Tally Concurrency-Safe Increment)
app.post('/api/scores/increment', async (req, res) => {
    const { contestant_id, delta, staff_name, passcode, sub_round } = req.body;
    
    // ตรวจสอบความถูกต้องของรหัสความปลอดภัย (Staff Passcode หรือ Admin Passcode)
    const validCodes = ['admin2026', '2026', 'freshy2026', USERS.admin, USERS.staff, 'staff2026'];
    const pass = (passcode || '').trim();
    if (!validCodes.includes(pass)) {
        return res.status(403).json({ success: false, message: 'รหัสผ่านทีมงาน (Passcode) ไม่ถูกต้อง' });
    }

    if (!contestant_id) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุหมายเลขผู้เข้าประกวด' });
    }

    const amount = parseInt(delta) || 0;
    if (amount === 0) {
        return res.status(400).json({ success: false, message: 'คะแนนที่เพิ่มหรือลดต้องไม่เป็น 0' });
    }

    // กำหนดช่องที่ต้องการบวกคะแนน (c1 = ออนไลน์, c2 = รอบแรก [ค่าเริ่มต้น], c3 = รอบสอง)
    let field = 'score_c2';
    if (sub_round === 'c1' || sub_round === 'online') field = 'score_c1';
    else if (sub_round === 'c3' || sub_round === 'round2' || sub_round === 'onsite2') field = 'score_c3';

    try {
        const initC1 = (field === 'score_c1') ? Math.max(0, amount) : 0;
        const initC2 = (field === 'score_c2') ? Math.max(0, amount) : 0;
        const initC3 = (field === 'score_c3') ? Math.max(0, amount) : 0;
        const initTotal = initC1 + initC2 + initC3;

        const query = `
            INSERT INTO scores (judge_id, contestant_id, round_id, score_c1, score_c2, score_c3, total_score)
            VALUES ('admin', ?, 'popular', ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                ${field} = GREATEST(0, ${field} + ?),
                total_score = GREATEST(0, score_c1 + score_c2 + score_c3)
        `;
        await pool.execute(query, [contestant_id, initC1, initC2, initC3, initTotal, amount]);

        // เคลียร์แคช
        scoresCache.timestamp = 0;
        scoresCache.version++;
        summaryCache.timestamp = 0;
        summaryCache.version++;

        // ดึงคะแนนล่าสุดกลับไปตอบสนอง
        const [rows] = await pool.execute(
            `SELECT score_c1, score_c2, score_c3, total_score FROM scores WHERE judge_id = 'admin' AND contestant_id = ? AND round_id = 'popular'`,
            [contestant_id]
        );
        const row = rows[0] || {};
        const newTotal = row.total_score !== undefined ? row.total_score : initTotal;

        res.json({
            success: true,
            message: `อัปเดตคะแนน ${contestant_id} สำเร็จ (${amount > 0 ? '+' : ''}${amount})`,
            contestant_id,
            sub_round: field,
            delta: amount,
            score_c1: row.score_c1 || 0,
            score_c2: row.score_c2 || 0,
            score_c3: row.score_c3 || 0,
            new_total: newTotal,
            staff_name: staff_name || 'Staff'
        });
    } catch (error) {
        console.error('❌ Error incrementing score:', error.message);
        res.status(500).json({ success: false, error: 'Failed to increment score' });
    }
});

async function calculateSummary() {
    let contestants;
    try {
        [contestants] = await pool.execute('SELECT id, name, nickname, faculty, category, image, COALESCE(status, \'active\') AS status FROM contestants');
    } catch (err) {
        if (err.message.includes("Unknown column 'status'")) {
            try { await pool.execute("ALTER TABLE contestants ADD COLUMN status VARCHAR(20) DEFAULT 'active'"); } catch (e) {}
            [contestants] = await pool.execute('SELECT id, name, nickname, faculty, category, image, \'active\' AS status FROM contestants');
        } else {
            throw err;
        }
    }
    const [scores] = await pool.execute('SELECT * FROM scores');

    const judges = ['judge1', 'judge2', 'judge3', 'judge4', 'judge5'];
    const conTalentJudges = ['judge1', 'judge2', 'judge3'];
    const categoriesData = {};

    for (const [catKey, catName] of Object.entries(CATEGORIES)) {
        const catContestants = contestants.filter(c => c.category === catKey);
        const list = catContestants.map(c => {
            const contestantScores = scores.filter(s => s.contestant_id === c.id);
            const rounds = {};
            let preTotal = 0;

            // 1. รอบห้องดำ (5 กรรมการ รวมเต็ม 200)
            rounds.blackroom = { judges: {}, total: 0 };
            judges.forEach(jId => {
                const rec = contestantScores.find(s => s.judge_id === jId && s.round_id === 'blackroom');
                const score = rec ? rec.total_score : 0;
                rounds.blackroom.judges[jId] = score;
                rounds.blackroom.total += score;
                preTotal += score;
            });

            // 2. รอบ Grand Opening (5 กรรมการ รวมเต็ม 200)
            rounds.grand = { judges: {}, total: 0 };
            judges.forEach(jId => {
                const rec = contestantScores.find(s => s.judge_id === jId && s.round_id === 'grand');
                const score = rec ? rec.total_score : 0;
                rounds.grand.judges[jId] = score;
                rounds.grand.total += score;
                preTotal += score;
            });

            // 3. รอบ Popular Vote (แยกต่างหาก • ไม่นำไปรวมใน preTotal รอบคัดเลือก TOP 5)
            // ในช่องแบ่งเป็น 3 รอบ: 1. ออนไลน์ (score_c1), 2. วันจริงรอบแรก (score_c2), 3. วันจริงรอบสอง (score_c3)
            const popRec = contestantScores.find(s => s.round_id === 'popular' && (s.judge_id === 'admin' || s.judge_id === 'admin2' || s.judge_id === 'staff')) ||
                           contestantScores.find(s => s.round_id === 'popular');
            const popC1 = popRec ? (popRec.score_c1 || 0) : 0; // 1. ออนไลน์
            const popC2 = popRec ? (popRec.score_c2 || 0) : 0; // 2. วันจริงรอบแรก
            const popC3 = popRec ? (popRec.score_c3 || 0) : 0; // 3. วันจริงรอบสอง
            const popTotal = popRec ? (popRec.total_score || (popC1 + popC2 + popC3)) : (popC1 + popC2 + popC3);
            rounds.popular = {
                judges: { admin: popTotal },
                total: popTotal,
                score: popTotal,
                score_c1: popC1,
                score_c2: popC2,
                score_c3: popC3,
                online: popC1,
                onsite1: popC2,
                onsite2: popC3
            };
            // หมายเหตุ: เกณฑ์ Popular Vote เป็นรางวัลพิเศษแยกต่างหาก ไม่บวกเข้า preTotal เพื่อให้รอบคัดเลือก TOP 5 มาจากคะแนนกรรมการแท้จริง

            return {
                id: c.id,
                name: c.name,
                nickname: c.nickname || '',
                faculty: c.faculty || '',
                category: c.category,
                categoryName: catName,
                status: c.status || 'active',
                image: c.image || 'default.jpg',
                rounds,
                preTotal
            };
        });
        list.sort((a, b) => {
            if (b.preTotal !== a.preTotal) return b.preTotal - a.preTotal;
            const numA = parseInt((a.id || '').replace(/\D/g, '')) || 0;
            const numB = parseInt((b.id || '').replace(/\D/g, '')) || 0;
            if (numA !== numB) return numA - numB;
            return (a.id || '').localeCompare(b.id || '');
        });
        categoriesData[catKey] = list;
    }

    // แยกผลคะแนนรอบความสามารถพิเศษของ Miss Congeniality (เกณฑ์ 5 ข้อ เต็ม 100 • กรรมการ 3 ท่าน ก.1–ก.3) ออกต่างหาก ไม่ปนกับ TOP 5 / TOP 3
    const missConTalent = contestants
        .filter(c => c.category === 'congeniality')
        .map(c => {
            const contestantScores = scores.filter(s => s.contestant_id === c.id);
            const talentJudges = {};
            let total = 0;
            conTalentJudges.forEach(jId => {
                const rec = contestantScores.find(s => s.judge_id === jId && s.round_id === 'congeniality');
                const score = rec ? rec.total_score : 0;
                talentJudges[jId] = rec ? score : null;
                total += score;
            });
            return {
                id: c.id,
                name: c.name,
                nickname: c.nickname || '',
                faculty: c.faculty || '',
                category: c.category,
                categoryName: CATEGORIES.congeniality,
                status: c.status || 'active',
                image: c.image || 'default.jpg',
                judges: talentJudges,
                total,
                avg: Number((total / 3).toFixed(2))
            };
        })
        .sort((a, b) => {
            if (b.total !== a.total) return b.total - a.total;
            const numA = parseInt((a.id || '').replace(/\D/g, '')) || 0;
            const numB = parseInt((b.id || '').replace(/\D/g, '')) || 0;
            if (numA !== numB) return numA - numB;
            return (a.id || '').localeCompare(b.id || '');
        });

    const TOP5_CATEGORY_KEYS = ['miss', 'mister', 'queen', 'congeniality', 'jumbo'];
    const TOP3_CATEGORY_KEYS = ['miss', 'mister', 'queen', 'jumbo']; // Miss Con แข่งถึงแค่รอบ TOP 5 เท่านั้น
    const top5ByCategory = {};
    const top3ByCategory = {};
    const finalRankingsByCategory = {};
    const top5Finalists = [];
    const top3Finalists = [];
    const finalRankings = [];

    const awardTitles = ['👑 ชนะเลิศ', '🥈 รองชนะเลิศอันดับ 1', '🥉 รองชนะเลิศอันดับ 2'];

    for (const catKey of TOP5_CATEGORY_KEYS) {
        const catList = categoriesData[catKey] || [];
        const catName = CATEGORIES[catKey] || catKey;
        const canAdvanceToTop3 = TOP3_CATEGORY_KEYS.includes(catKey);

        // ผู้เข้าประกวดที่สละสิทธิ์ (status === 'resigned') จะไม่ได้รับคัดเลือกเข้าสู่รอบ TOP 5
        // เกณฑ์คัดเลือก TOP 5 แยกประเภท: 4 อันดับแรกจากคะแนน 2 รอบ (ห้องดำ + Grand) + อันดับ 1 Popular Vote ของประเภทนั้น (เข้ารอบอัตโนมัติ)
        const eligibleForTop5 = catList.filter(c => c.status !== 'resigned');

        // หาผู้ที่ได้คะแนน Popular Vote สูงสุดของประเภทนี้ (ต้อง > 0 และไม่สละสิทธิ์)
        const popCandidates = [...eligibleForTop5].sort((a, b) => {
            const popA = a.rounds?.popular?.total || 0;
            const popB = b.rounds?.popular?.total || 0;
            if (popB !== popA) return popB - popA;
            if (b.preTotal !== a.preTotal) return b.preTotal - a.preTotal;
            const numA = parseInt((a.id || '').replace(/\D/g, '')) || 0;
            const numB = parseInt((b.id || '').replace(/\D/g, '')) || 0;
            if (numA !== numB) return numA - numB;
            return (a.id || '').localeCompare(b.id || '');
        });
        const popWinner = (popCandidates[0] && (popCandidates[0].rounds?.popular?.total || 0) > 0)
            ? popCandidates[0]
            : null;

        let top5Selected;
        if (popWinner) {
            const top4FromPre = eligibleForTop5
                .filter(c => c.id !== popWinner.id)
                .slice(0, 4);
            top5Selected = [...top4FromPre, popWinner];
        } else {
            top5Selected = eligibleForTop5.slice(0, 5);
        }

        const catTop5 = top5Selected.map(finalist => {
            const contestantScores = scores.filter(s => s.contestant_id === finalist.id);
            const speedJudges = {};
            let speedTotal = 0;
            judges.forEach(jId => {
                const rec = contestantScores.find(s => s.judge_id === jId && s.round_id === 'speed');
                const score = rec ? rec.total_score : 0;
                speedJudges[jId] = score;
                speedTotal += score;
            });
            const isPopularFastTrack = Boolean(popWinner && finalist.id === popWinner.id);
            return {
                ...finalist,
                preRank: eligibleForTop5.findIndex(x => x.id === finalist.id) + 1,
                isPopularFastTrack,
                qualifiedBy: isPopularFastTrack ? 'popular' : 'pre',
                popularTotal: finalist.rounds?.popular?.total || 0,
                speedJudges,
                speedTotal
            };
        });

        catTop5.sort((a, b) => {
            if (b.speedTotal !== a.speedTotal) return b.speedTotal - a.speedTotal;
            if (b.preTotal !== a.preTotal) return b.preTotal - a.preTotal;
            const numA = parseInt((a.id || '').replace(/\D/g, '')) || 0;
            const numB = parseInt((b.id || '').replace(/\D/g, '')) || 0;
            if (numA !== numB) return numA - numB;
            return (a.id || '').localeCompare(b.id || '');
        });
        catTop5.forEach((f, idx) => {
            f.speedRank = idx + 1;
            f.isTop3 = canAdvanceToTop3 ? (idx < 3) : false;
            f.stopsAtTop5 = !canAdvanceToTop3;
        });

        top5ByCategory[catKey] = catTop5;
        top5Finalists.push(...catTop5);

        if (!canAdvanceToTop3) {
            continue; // Miss Congeniality สิ้นสุดที่รอบ TOP 5 (Speed) ไม่เข้าสู่รอบ TOP 3 ตอบคำถาม
        }

        // ผู้เข้าประกวดที่สละสิทธิ์จะไม่ได้รับคัดเลือกเข้าสู่รอบ TOP 3 (คัดสูงสุด 3 อันดับแรกของแต่ละประเภท)
        const eligibleForTop3 = catTop5.filter(f => f.status !== 'resigned');
        const top3Selected = eligibleForTop3.slice(0, 3);
        const catTop3 = top3Selected.map(finalist => {
            const contestantScores = scores.filter(s => s.contestant_id === finalist.id);
            const qaJudges = {};
            let qaTotal = 0;
            judges.forEach(jId => {
                const rec = contestantScores.find(s => s.judge_id === jId && s.round_id === 'qa');
                const score = rec ? rec.total_score : 0;
                qaJudges[jId] = score;
                qaTotal += score;
            });
            const avgScore = Number((qaTotal / 5).toFixed(2));
            return { ...finalist, qaJudges, qaTotal, avgScore };
        });

        catTop3.sort((a, b) => {
            if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
            if (b.speedTotal !== a.speedTotal) return b.speedTotal - a.speedTotal;
            if (b.preTotal !== a.preTotal) return b.preTotal - a.preTotal;
            const numA = parseInt((a.id || '').replace(/\D/g, '')) || 0;
            const numB = parseInt((b.id || '').replace(/\D/g, '')) || 0;
            if (numA !== numB) return numA - numB;
            return (a.id || '').localeCompare(b.id || '');
        });
        catTop3.forEach((f, idx) => {
            f.finalRank = idx + 1;
            f.award = idx === 0 ? `👑 ชนะเลิศ ${catName}` : awardTitles[idx];
        });

        const remaining = catTop5.slice(3, 5);
        remaining.forEach((f, idx) => {
            f.finalRank = idx + 4;
            f.qaJudges = {};
            f.qaTotal = 0;
            f.avgScore = 0;
            f.award = idx === 0 ? 'รองชนะเลิศอันดับ 3' : 'รองชนะเลิศอันดับ 4';
        });

        const catRankings = [...catTop3, ...remaining];

        top3ByCategory[catKey] = catTop3;
        finalRankingsByCategory[catKey] = catRankings;

        top3Finalists.push(...catTop3);
        finalRankings.push(...catRankings);
    }

    // สรุปผลรอบชุดธีม (ชุด THEME) แยก 3 หมวด: Miss, Mister และ LGBTQ+ (Miss Queen + Miss Con + Miss Jumbo)
    // เกณฑ์: 1. ตรงตามธีมงาน (10) | 2. บุคลิกภาพ/มั่นใจ (10) | 3. ความสวยงามของเครื่องแต่งกาย (10) | 4. หน้าตา/ผิวพรรณ/รูปร่าง/สัดส่วน (10) = เต็ม 40
    // คำนวณ: นำคะแนนแต่ละเกณฑ์จากกรรมการทั้ง 5 ท่านมารวมกันแล้วหาร 5 จากนั้นรวมเป็นคะแนนสุทธิเต็ม 40
    const THEME_GROUPS = [
        { key: 'miss', name: 'Miss', cats: ['miss'] },
        { key: 'mister', name: 'Mister', cats: ['mister'] },
        { key: 'lgbtq', name: 'LGBTQ+', cats: ['queen', 'congeniality', 'jumbo'] }
    ];
    const themeByGroup = {};
    const themeWinners = {};
    const themeResults = [];

    for (const grp of THEME_GROUPS) {
        const grpContestants = contestants.filter(c => grp.cats.includes(c.category));
        const grpList = grpContestants.map(c => {
            const contestantScores = scores.filter(s => s.contestant_id === c.id && s.round_id === 'theme');
            const themeJudges = {};
            const critSums = { c1: 0, c2: 0, c3: 0, c4: 0 };
            let rawTotal = 0;

            judges.forEach(jId => {
                const rec = contestantScores.find(s => s.judge_id === jId);
                if (rec) {
                    const tot = rec.total_score || 0;
                    themeJudges[jId] = tot;
                    rawTotal += tot;
                    critSums.c1 += (rec.score_c1 || 0);
                    critSums.c2 += (rec.score_c2 || 0);
                    critSums.c3 += (rec.score_c3 || 0);
                    critSums.c4 += (rec.score_c4 || 0);
                } else {
                    themeJudges[jId] = null;
                }
            });

            const critAvgs = {
                c1: Number((critSums.c1 / 5).toFixed(2)),
                c2: Number((critSums.c2 / 5).toFixed(2)),
                c3: Number((critSums.c3 / 5).toFixed(2)),
                c4: Number((critSums.c4 / 5).toFixed(2))
            };
            const avgScore = Number((critAvgs.c1 + critAvgs.c2 + critAvgs.c3 + critAvgs.c4).toFixed(2));

            return {
                id: c.id,
                name: c.name,
                nickname: c.nickname || '',
                faculty: c.faculty || '',
                category: c.category,
                categoryName: CATEGORIES[c.category] || c.category,
                themeGroup: grp.key,
                themeGroupName: grp.name,
                status: c.status || 'active',
                image: c.image || 'default.jpg',
                judges: themeJudges,
                critSums,
                critAvgs,
                rawTotal,
                avgScore
            };
        });

        grpList.sort((a, b) => {
            const resA = a.status === 'resigned' ? 1 : 0;
            const resB = b.status === 'resigned' ? 1 : 0;
            if (resA !== resB) return resA - resB;
            if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
            if (b.rawTotal !== a.rawTotal) return b.rawTotal - a.rawTotal;
            const numA = parseInt((a.id || '').replace(/\D/g, '')) || 0;
            const numB = parseInt((b.id || '').replace(/\D/g, '')) || 0;
            if (numA !== numB) return numA - numB;
            return (a.id || '').localeCompare(b.id || '');
        });

        grpList.forEach((item, idx) => {
            item.themeRank = idx + 1;
            item.isWinner = item.status !== 'resigned' && idx === 0 && item.rawTotal > 0;
        });

        themeByGroup[grp.key] = grpList;
        themeWinners[grp.key] = grpList.find(x => x.isWinner) || null;
        themeResults.push(...grpList);
    }

    // สรุปผลผู้เข้าชิงอันดับ 1 ของทั้ง 5 ประเภท และคัดเลือกผู้ชนะเลิศ POPULAR VOTE เพียง 1 เดียวจากทั้ง 5 คน
    const popularCategoryLeaders = {};
    const popularTopCandidates = [];

    for (const [catKey, list] of Object.entries(categoriesData)) {
        const sorted = [...list].sort((a, b) => {
            const scoreA = a.rounds?.popular?.total || 0;
            const scoreB = b.rounds?.popular?.total || 0;
            if (scoreB !== scoreA) return scoreB - scoreA;
            const numA = parseInt((a.id || '').replace(/\D/g, '')) || 0;
            const numB = parseInt((b.id || '').replace(/\D/g, '')) || 0;
            if (numA !== numB) return numA - numB;
            return (a.id || '').localeCompare(b.id || '');
        });
        const top1 = sorted[0];
        if (top1) {
            const candidate = {
                id: top1.id,
                name: top1.name,
                nickname: top1.nickname,
                faculty: top1.faculty,
                category: top1.category,
                categoryName: top1.categoryName,
                image: top1.image,
                score_c1: top1.rounds?.popular?.score_c1 || 0,
                score_c2: top1.rounds?.popular?.score_c2 || 0,
                score_c3: top1.rounds?.popular?.score_c3 || 0,
                total: top1.rounds?.popular?.total || 0
            };
            popularCategoryLeaders[catKey] = candidate;
            popularTopCandidates.push(candidate);
        } else {
            popularCategoryLeaders[catKey] = null;
        }
    }

    // คัดเลือกคนที่มีคะแนน Popular Vote สูงสุดเพียงคนเดียวเท่านั้น จากผู้เข้าประกวดทั้งหมด
    const allContestantsForPop = [];
    for (const list of Object.values(categoriesData)) {
        allContestantsForPop.push(...list);
    }
    allContestantsForPop.sort((a, b) => {
        const scoreA = a.rounds?.popular?.total || 0;
        const scoreB = b.rounds?.popular?.total || 0;
        if (scoreB !== scoreA) return scoreB - scoreA;
        const numA = parseInt((a.id || '').replace(/\D/g, '')) || 0;
        const numB = parseInt((b.id || '').replace(/\D/g, '')) || 0;
        if (numA !== numB) return numA - numB;
        return (a.id || '').localeCompare(b.id || '');
    });

    const topContestant = allContestantsForPop[0];
    const popularWinner = (topContestant && (topContestant.rounds?.popular?.total || 0) > 0)
        ? {
            id: topContestant.id,
            name: topContestant.name,
            nickname: topContestant.nickname,
            faculty: topContestant.faculty,
            category: topContestant.category,
            categoryName: topContestant.categoryName,
            image: topContestant.image,
            score_c1: topContestant.rounds?.popular?.score_c1 || 0,
            score_c2: topContestant.rounds?.popular?.score_c2 || 0,
            score_c3: topContestant.rounds?.popular?.score_c3 || 0,
            total: topContestant.rounds?.popular?.total || 0
        }
        : null;

    // มาร์กให้ตัวแทน 5 คนทราบว่าใครคือผู้ชนะเพียง 1 เดียว
    for (const catKey of Object.keys(popularCategoryLeaders)) {
        const c = popularCategoryLeaders[catKey];
        if (c) {
            c.isOverallWinner = Boolean(popularWinner && c.id === popularWinner.id);
        }
    }

    return {
        categories: categoriesData,
        top5: top5Finalists,
        top3: top3Finalists,
        finalRankings,
        top5ByCategory,
        top3ByCategory,
        finalRankingsByCategory,
        themeByGroup,
        themeWinners,
        themeResults,
        missConTalent,
        popularWinner, // ผู้ชนะเลิศ Popular Vote เพียงคนเดียวเท่านั้น
        popularWinners: popularCategoryLeaders, // ตัวแทนอันดับ 1 แต่ละประเภท
        popularCategoryLeaders
    };
}

// ==================================================
// Admin Score Simulation & Reset (สำหรับทดสอบ Logic คะแนน)
// ==================================================
app.post('/api/admin/simulate-scores', async (req, res) => {
    const { role, includeConTalent } = req.body || {};
    if (role !== 'admin' && role !== 'admin2') {
        return res.status(403).json({ success: false, message: 'เฉพาะ Admin เท่านั้นที่จำลองคะแนนได้' });
    }

    try {
        const [contestants] = await pool.execute('SELECT id, category, COALESCE(status, \'active\') AS status FROM contestants');
        const activeContestants = contestants.filter(c => c.status !== 'resigned');
        if (activeContestants.length === 0) {
            return res.status(400).json({ success: false, message: 'ไม่พบผู้เข้าประกวดที่เปิดใช้งานสำหรับจำลองคะแนน' });
        }

        const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
        const judges = ['judge1', 'judge2', 'judge3', 'judge4', 'judge5'];

        // ล้างคะแนนรอบวันจริงเดิมออกก่อน (ยกเว้นรอบความสามารถ Miss Con เว้นแต่เลือกจำลองด้วย)
        if (includeConTalent) {
            await pool.execute('DELETE FROM scores');
        } else {
            await pool.execute("DELETE FROM scores WHERE round_id != 'congeniality'");
        }

        const scoreRows = [];
        const pushRow = (jId, cId, rId, c1 = 0, c2 = 0, c3 = 0, c4 = 0, c5 = 0, c6 = 0) => {
            const total = (rId === 'popular') ? (c1 + c2 + c3) : (c1 + c2 + c3 + c4 + c5 + c6);
            scoreRows.push([jId, cId, rId, c1, c2, c3, c4, c5, c6, total]);
        };

        // 1. จำลองรอบห้องดำ (blackroom), Grand Opening (grand), ชุดธีม (theme) และ Popular Vote
        const preTotalMap = new Map();
        for (const c of activeContestants) {
            let preSum = 0;
            for (const jId of judges) {
                const b1 = randInt(6, 10), b2 = randInt(6, 10), b3 = randInt(6, 10), b4 = randInt(6, 10);
                preSum += (b1 + b2 + b3 + b4);
                pushRow(jId, c.id, 'blackroom', b1, b2, b3, b4, 0, 0);

                const g1 = randInt(6, 10), g2 = randInt(6, 10), g3 = randInt(6, 10), g4 = randInt(6, 10);
                preSum += (g1 + g2 + g3 + g4);
                pushRow(jId, c.id, 'grand', g1, g2, g3, g4, 0, 0);

                const t1 = randInt(6, 10), t2 = randInt(6, 10), t3 = randInt(6, 10), t4 = randInt(6, 10);
                pushRow(jId, c.id, 'theme', t1, t2, t3, t4, 0, 0);
            }
            preTotalMap.set(c.id, preSum);
        }

        // จำลอง Popular Vote แยกแต่ละหมวด โดยตั้งใจให้มีบางหมวดที่ผู้ได้คะแนนโหวตสูงสุดไม่ได้อยู่ใน Top 4 รอบคัดเลือก เพื่อทดสอบเงื่อนไข 4+1 อัตโนมัติ
        const byCat = {};
        for (const c of activeContestants) {
            if (!byCat[c.category]) byCat[c.category] = [];
            byCat[c.category].push(c);
        }
        for (const [catKey, catList] of Object.entries(byCat)) {
            const sortedByPre = [...catList].sort((a, b) => (preTotalMap.get(b.id) || 0) - (preTotalMap.get(a.id) || 0));
            const fastTrackTarget = sortedByPre.length >= 5 ? sortedByPre[sortedByPre.length - 1] : sortedByPre[0];
            for (const c of catList) {
                const isTarget = fastTrackTarget && c.id === fastTrackTarget.id;
                const p1 = isTarget ? randInt(350, 550) : randInt(20, 180);
                const p2 = isTarget ? randInt(300, 500) : randInt(10, 150);
                const p3 = isTarget ? randInt(250, 450) : randInt(10, 140);
                pushRow('admin', c.id, 'popular', p1, p2, p3, 0, 0, 0);
            }
        }

        if (includeConTalent) {
            const conContestants = activeContestants.filter(c => c.category === 'congeniality');
            for (const c of conContestants) {
                for (const jId of ['judge1', 'judge2', 'judge3']) {
                    pushRow(jId, c.id, 'congeniality', randInt(20, 30), randInt(20, 30), randInt(13, 20), randInt(6, 10), randInt(6, 10), 0);
                }
            }
        }

        const batchInsertScores = async (rows) => {
            if (rows.length === 0) return;
            const placeholders = rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
            const flat = rows.flat();
            await pool.execute(`
                INSERT INTO scores (judge_id, contestant_id, round_id, score_c1, score_c2, score_c3, score_c4, score_c5, score_c6, total_score)
                VALUES ${placeholders}
                ON DUPLICATE KEY UPDATE
                    score_c1 = VALUES(score_c1),
                    score_c2 = VALUES(score_c2),
                    score_c3 = VALUES(score_c3),
                    score_c4 = VALUES(score_c4),
                    score_c5 = VALUES(score_c5),
                    score_c6 = VALUES(score_c6),
                    total_score = VALUES(total_score)
            `, flat);
        };

        await batchInsertScores(scoreRows);

        // 2. คำนวณ TOP 5 แยกประเภท แล้วจำลองคะแนนรอบ Speed ให้ผู้ผ่านเข้ารอบ TOP 5 ของทุกหมวด (รวม Miss Con)
        const midSummary = await calculateSummary();
        const speedRows = [];
        for (const f of (midSummary.top5 || [])) {
            for (const jId of judges) {
                const s1 = randInt(6, 10), s2 = randInt(6, 10), s3 = randInt(6, 10), s4 = randInt(6, 10);
                const total = s1 + s2 + s3 + s4;
                speedRows.push([jId, f.id, 'speed', s1, s2, s3, s4, 0, 0, total]);
            }
        }
        await batchInsertScores(speedRows);

        // 3. คำนวณ TOP 3 แยกประเภท (ไม่รวม Miss Con) แล้วจำลองคะแนนรอบตอบคำถามชี้ขาด (qa)
        const preQaSummary = await calculateSummary();
        const qaRows = [];
        for (const f of (preQaSummary.top3 || [])) {
            for (const jId of judges) {
                const q1 = randInt(7, 10), q2 = randInt(14, 20), q3 = randInt(14, 20), q4 = randInt(14, 20), q5 = randInt(7, 10), q6 = randInt(14, 20);
                const total = q1 + q2 + q3 + q4 + q5 + q6;
                qaRows.push([jId, f.id, 'qa', q1, q2, q3, q4, q5, q6, total]);
            }
        }
        await batchInsertScores(qaRows);

        scoresCache.timestamp = 0;
        scoresCache.version++;
        summaryCache.timestamp = 0;
        summaryCache.version++;

        const finalSummary = await calculateSummary();
        summaryCache = { data: finalSummary, timestamp: Date.now(), version: summaryCache.version };

        res.json({
            success: true,
            message: `จำลองคะแนนทดสอบครบทุกรอบสำเร็จ (${activeContestants.length} คน • TOP 5 ${finalSummary.top5.length} คน • TOP 3 ${finalSummary.top3.length} คน)`,
            totalRows: scoreRows.length + speedRows.length + qaRows.length,
            summary: finalSummary
        });
    } catch (error) {
        console.error('❌ Simulate scores error:', error.message);
        res.status(500).json({ success: false, message: 'จำลองคะแนนไม่สำเร็จ: ' + error.message });
    }
});

app.post('/api/admin/clear-scores', async (req, res) => {
    const { role, scope } = req.body || {};
    if (role !== 'admin' && role !== 'admin2') {
        return res.status(403).json({ success: false, message: 'เฉพาะ Admin เท่านั้นที่ล้างคะแนนได้' });
    }
    try {
        if (scope === 'all') {
            await pool.execute('DELETE FROM scores');
        } else {
            await pool.execute("DELETE FROM scores WHERE round_id != 'congeniality'");
        }
        scoresCache.timestamp = 0;
        scoresCache.version++;
        summaryCache.timestamp = 0;
        summaryCache.version++;
        res.json({
            success: true,
            message: scope === 'all' ? 'ล้างคะแนนทั้งหมดเรียบร้อย' : 'ล้างคะแนนรอบวันจริงเรียบร้อย (เก็บคะแนนความสามารถ Miss Con ไว้)'
        });
    } catch (error) {
        console.error('❌ Clear scores error:', error.message);
        res.status(500).json({ success: false, message: 'ล้างคะแนนไม่สำเร็จ: ' + error.message });
    }
});

app.get('/api/export', async (req, res) => {
    res.status(500).send('API Export is simplified in this version.');
});

process.on('uncaughtException', (err) => console.error('⚠️ Uncaught Exception:', err.message));
process.on('unhandledRejection', (reason) => console.error('⚠️ Unhandled Rejection:', reason));

function getLocalNetworkUrls(listenPort) {
    const nets = os.networkInterfaces();
    const lanList = [];
    for (const [ifaceName, addrs] of Object.entries(nets)) {
        for (const info of addrs || []) {
            if (info.family === 'IPv4' && !info.internal) {
                lanList.push({ ifaceName, url: `http://${info.address}:${listenPort}` });
            }
        }
    }
    const priority = (name) => (/wi-?fi|wlan|ethernet/i.test(name) ? 0 : (/vpn|tailscale|radmin|hamachi|virtual|vmware|vbox/i.test(name) ? 2 : 1));
    lanList.sort((a, b) => priority(a.ifaceName) - priority(b.ifaceName));
    return lanList;
}

app.listen(port, '0.0.0.0', () => {
    console.log(`🚀 Server RMUTK FRESHY 2026 is running on port ${port}!`);
    console.log(`   ➜ Local:   http://localhost:${port}`);
    const lanUrls = getLocalNetworkUrls(port);
    if (lanUrls.length === 0) {
        console.log('   ➜ Network: (ไม่พบ IP วง LAN/Wi-Fi)');
    } else {
        lanUrls.forEach(({ ifaceName, url }) => {
            console.log(`   ➜ ${ifaceName}: ${url}`);
        });
        console.log(`   📺 จอเวที:  ${lanUrls[0].url}/live-popular`);
    }
});