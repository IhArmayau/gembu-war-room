const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { neon } = require('@neondatabase/serverless');

const PORT = process.env.PORT || 5000;
const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;

async function initDb() {
  if (!sql) {
    console.warn('[DB] DATABASE_URL not set; skipping table init');
    return;
  }
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS results (
        id SERIAL PRIMARY KEY,
        pu_id TEXT,
        constituency TEXT,
        ward TEXT,
        bvas_accredited INT DEFAULT 0,
        rejected_votes INT DEFAULT 0,
        scores JSONB DEFAULT '{}',
        total_votes INT DEFAULT 0,
        photo_url TEXT,
        is_over_voting BOOLEAN DEFAULT false,
        forensic_flags TEXT[] DEFAULT '{}',
        timestamp TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    console.log('[DB] Table ready');
  } catch (e) {
    console.error('[DB] Init failed:', e.message);
  }
}
initDb();

const parseUrl = (reqUrl) => {
  const parsed = new URL(reqUrl, `http://localhost:${PORT}`);
  return { pathname: parsed.pathname, searchParams: parsed.searchParams };
};

const serveStaticFile = (res, filePath, contentType, cacheControl) => {
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (fs.existsSync(filePath)) {
    const headers = { 'Content-Type': contentType };
    if (cacheControl) headers['Cache-Control'] = cacheControl;
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  } else {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'error', message: 'File not found' }));
  }
};

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'OPTIONS, GET, POST');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const { pathname, searchParams } = parseUrl(req.url);

  if (req.method === 'GET' && (pathname === '/health' || pathname === '/ping' || pathname === '/keep-alive')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', time: new Date().toISOString() }));
    return;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/dashboard.html')) {
    serveStaticFile(res, path.join(__dirname, 'index.html'), 'text/html');
    return;
  }

  if (req.method === 'GET' && pathname === '/situation-entry.html') {
    serveStaticFile(res, path.join(__dirname, 'situation-entry.html'), 'text/html');
    return;
  }

  if (req.method === 'GET' && pathname === '/manifest.json') {
    serveStaticFile(
      res,
      path.join(__dirname, 'manifest.json'),
      'application/manifest+json',
      'no-store, no-cache, must-revalidate'
    );
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/logos/')) {
    const filePath = path.join(__dirname, pathname);
    const ext = path.extname(filePath).toLowerCase();
    const contentType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
    serveStaticFile(res, filePath, contentType, 'no-store, no-cache, must-revalidate');
    return;
  }

  if (req.method === 'GET' && /\.(jpg|jpeg|png|webp)$/i.test(pathname)) {
    const filePath = path.join(__dirname, pathname);
    const ext = path.extname(filePath).toLowerCase();
    const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    serveStaticFile(res, filePath, contentType, 'no-store, no-cache, must-revalidate');
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
    const safeName = path.basename(pathname);
    const tempUploadPath = path.join(os.tmpdir(), 'gembu_uploads', safeName);
    const ext = path.extname(tempUploadPath).toLowerCase();
    const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    serveStaticFile(res, tempUploadPath, contentType);
    return;
  }

  if (req.method === 'POST' && pathname === '/submit') {
    let body = [];
    req.on('data', chunk => { body.push(chunk); });
    req.on('end', async () => {
      try {
        if (!sql) {
          throw new Error('DATABASE_URL is not configured');
        }

        const bufferBody = Buffer.concat(body);
        const contentType = req.headers['content-type'] || '';
        let pu_id, constituency, ward, bvas_accredited, total_votes, rejected_votes, scores, photo_url = null;
        let forensicFlags = [];
        let isOverVoting = false;

        if (contentType.includes('multipart/form-data')) {
          const boundaryMatch = contentType.match(/boundary=([^;]+)/);
          const boundary = boundaryMatch ? boundaryMatch[1].trim() : '';
          const parts = boundary ? bufferBody.toString('binary').split('--' + boundary) : [];
          const fields = {};
          let fileBuffer = null;
          let filename = '';

          parts.forEach(part => {
            if (part.includes('Content-Disposition')) {
              const nameMatch = part.match(/name="([^"]+)"/);
              if (nameMatch) {
                const name = nameMatch[1];
                if (part.includes('filename="')) {
                  const fileMatch = part.match(/filename="([^"]+)"/);
                  if (fileMatch && fileMatch[1]) {
                    filename = fileMatch[1];
                    const headerEnd = part.indexOf('\r\n\r\n');
                    if (headerEnd !== -1) {
                      let rawContent = part.slice(headerEnd + 4);
                      if (rawContent.endsWith('\r\n')) {
                        rawContent = rawContent.slice(0, -2);
                      }
                      fileBuffer = Buffer.from(rawContent, 'binary');
                    }
                  }
                } else {
                  const headerEnd = part.indexOf('\r\n\r\n');
                  if (headerEnd !== -1) {
                    let value = part.slice(headerEnd + 4);
                    if (value.endsWith('\r\n')) {
                      value = value.slice(0, -2);
                    }
                    fields[name] = value.trim();
                  }
                }
              }
            }
          });

          pu_id = fields.pu_id || 'UNSPECIFIED';
          constituency = fields.constituency || 'Gembu';
          ward = fields.ward || 'Gembu A';
          bvas_accredited = parseInt(fields.bvas_accredited, 10) || 0;
          total_votes = parseInt(fields.total_votes, 10) || 0;
          rejected_votes = parseInt(fields.rejected_votes, 10) || 0;
          scores = fields.scores ? JSON.parse(fields.scores) : {};

          if (fileBuffer && filename) {
            const cleanPuId = String(pu_id).replace(/[^a-zA-Z0-9]/g, '_');
            const savedFilename = `ec8a_${cleanPuId}_${Date.now()}.jpg`;
            const uploadDir = path.join(os.tmpdir(), 'gembu_uploads');
            if (!fs.existsSync(uploadDir)) {
              fs.mkdirSync(uploadDir, { recursive: true });
            }
            fs.writeFileSync(path.join(uploadDir, savedFilename), fileBuffer);
            photo_url = `/uploads/${savedFilename}`;
          }
        } else {
          const data = JSON.parse(bufferBody.toString() || '{}');
          pu_id = data.pu_id || 'UNSPECIFIED';
          constituency = data.constituency || 'Gembu';
          ward = data.ward || 'Gembu A';
          bvas_accredited = parseInt(data.bvas_accredited, 10) || 0;
          rejected_votes = parseInt(data.rejected_votes, 10) || 0;
          scores = data.scores || {};
          total_votes = parseInt(data.total_votes, 10) || 0;
          photo_url = data.photo_url || null;
        }

        const cleanedScores = {};
        if (scores && typeof scores === 'object') {
          for (const [party, val] of Object.entries(scores)) {
            const num = parseInt(val, 10);
            cleanedScores[party] = Number.isNaN(num) ? 0 : num;
          }
        }

        const totalPartyVotes = Object.values(cleanedScores).reduce((a, b) => a + b, 0);
        const absoluteTotalVotes = totalPartyVotes + (rejected_votes || 0);

        if (absoluteTotalVotes > (bvas_accredited || 0)) {
          isOverVoting = true;
          forensicFlags.push('OVER_VOTING_DETECTED');
        }
        if (absoluteTotalVotes > 0 && ((rejected_votes || 0) / absoluteTotalVotes) > 0.25) {
          forensicFlags.push('HIGH_REJECTION_RATE_ANOMALY');
        }

        const inserted = await sql`
          INSERT INTO results (
            pu_id, constituency, ward, bvas_accredited, rejected_votes,
            scores, total_votes, photo_url, is_over_voting, forensic_flags
          )
          VALUES (
            ${pu_id}, ${constituency}, ${ward}, ${bvas_accredited}, ${rejected_votes},
            ${JSON.stringify(cleanedScores)}::jsonb, ${absoluteTotalVotes}, ${photo_url},
            ${isOverVoting}, ${forensicFlags}
          )
          RETURNING id
        `;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'success',
          message: 'Result collated successfully.',
          record_id: inserted[0].id
        }));
      } catch (err) {
        console.error('Submission Error:', err);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', message: err.message || 'Invalid payload' }));
      }
    });
  } else if (req.method === 'GET' && pathname === '/results') {
    (async () => {
      try {
        if (!sql) {
          return res.writeHead(500, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ status: 'error', message: 'DATABASE_URL is not configured' })
          );
        }
        const constituencyQuery = searchParams.get('constituency');
        const rows = constituencyQuery
          ? await sql`SELECT * FROM results WHERE LOWER(constituency) = LOWER(${constituencyQuery}) ORDER BY id ASC`
          : await sql`SELECT * FROM results ORDER BY id ASC`;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ total_submitting_units: rows.length, results: rows }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', message: e.message }));
      }
    })();
  } else if (req.method === 'GET' && pathname === '/export/csv') {
    (async () => {
      try {
        if (!sql) {
          return res.writeHead(500, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ status: 'error', message: 'DATABASE_URL is not configured' })
          );
        }
        const rows = await sql`SELECT * FROM results ORDER BY id ASC`;
        const csvHeader = 'ID,PU_ID,Constituency,Ward,BVAS_Accredited,Total_Votes,Rejected,Over_Voting,Photo_URL,Forensic_Flags,Timestamp\n';
        const csvRows = rows.map(r =>
          `${r.id},"${r.pu_id}","${r.constituency || 'Gembu'}","${r.ward}",${r.bvas_accredited},${r.total_votes},${r.rejected_votes},${r.is_over_voting},"${r.photo_url || ''}","${(r.forensic_flags || []).join(';')}","${r.timestamp}"`
        ).join('\n');

        res.writeHead(200, {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename=gembu_constituency_collation.csv'
        });
        res.end(csvHeader + csvRows);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', message: e.message }));
      }
    })();
  } else {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'error', message: 'Endpoint not found' }));
  }
});

server.listen(PORT, () => {
  console.log(`Gembu War Room Backend running on port ${PORT}`);
});
