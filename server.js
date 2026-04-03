const express = require('express');
const bodyParser = require('body-parser');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();
const nodemailer = require('nodemailer');

const app = express();
const PORT = process.env.PORT || 3000;

// File upload
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname);
    const base = file.fieldname + '-' + Date.now();
    cb(null, base + ext);
  }
});
const upload = multer({ storage });

app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use('/uploads', express.static(uploadDir));
app.use(express.static(path.join(__dirname, 'public')));

// DB init
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
const db = new sqlite3.Database(path.join(dataDir, 'applications.db'));

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    email TEXT NOT NULL,
    dob TEXT,
    grade TEXT,
    parent_name TEXT,
    contact TEXT,
    status TEXT NOT NULL DEFAULT 'Submitted',
    transcript_path TEXT,
    id_path TEXT,
    admin_notes TEXT,
    created_at TEXT,
    updated_at TEXT
  )`);
});

// Email transport
let transporter;
(async () => {
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });
    console.log('Using real SMTP transport');
  } else {
    const testAccount = await nodemailer.createTestAccount();
    transporter = nodemailer.createTransport({
      host: testAccount.smtp.host,
      port: testAccount.smtp.port,
      secure: testAccount.smtp.secure,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass
      }
    });
    console.log('Using Ethereal test SMTP details. Preview URL in console.');
  }
})();

async function sendEmail(to, subject, text) {
  if (!transporter) return;
  const from = process.env.FROM_EMAIL || 'noreply@school.example.com';
  const info = await transporter.sendMail({ from, to, subject, text });
  console.log('Email sent', info.messageId);
  if (nodemailer.getTestMessageUrl(info)) console.log('Preview:', nodemailer.getTestMessageUrl(info));
}

// Helpers
function basicAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Basic ')) {
    res.set('WWW-Authenticate', 'Basic realm="Admin"');
    return res.status(401).send('Authentication required');
  }
  const base64 = authHeader.split(' ')[1];
  const [user, pass] = Buffer.from(base64, 'base64').toString('utf8').split(':');
  const adminPass = process.env.ADMIN_PASS || 'admin123';
  if (pass === adminPass) return next();
  res.set('WWW-Authenticate', 'Basic realm="Admin"');
  return res.status(401).send('Invalid credentials');
}

// Pages
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

app.get('/track', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'track.html'));
});

app.get('/admin', basicAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'admin.html'));
});

// API
app.post('/apply', upload.fields([{ name: 'transcript', maxCount: 1 }, { name: 'id_scan', maxCount: 1 }]), (req, res) => {
  const body = req.body;
  const transcript = req.files?.transcript?.[0]?.filename || null;
  const id_scan = req.files?.id_scan?.[0]?.filename || null;

  const now = new Date().toISOString();
  const stmt = db.prepare(`INSERT INTO applications (full_name, email, dob, grade, parent_name, contact, status, transcript_path, id_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'Submitted', ?, ?, ?, ?)`);
  stmt.run(body.full_name, body.email, body.dob, body.grade, body.parent_name, body.contact, transcript, id_scan, now, now, function (err) {
    if (err) {
      console.error(err);
      return res.status(500).send('Failed to save application');
    }
    const appId = this.lastID;
    sendEmail(body.email, 'Application Received', `Your application has been received. Application ID: ${appId}. Current status: Submitted.`).catch(console.error);
    res.send(`<h1>Application Submitted</h1><p>ID: ${appId}</p><p><a href=\"/track\">Track status</a></p>`);
  });
  stmt.finalize();
});

app.get('/applications', (req, res) => {
  const { email, id } = req.query;
  let sql = 'SELECT * FROM applications';
  const params = [];
  if (email && id) {
    sql += ' WHERE email = ? AND id = ?';
    params.push(email, id);
  } else if (email) {
    sql += ' WHERE email = ?';
    params.push(email);
  } else if (id) {
    sql += ' WHERE id = ?';
    params.push(id);
  }
  db.all(sql, params, (err, rows) => {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: 'Database error' });
    }
    return res.json({ applications: rows });
  });
});

app.post('/admin/update', basicAuth, (req, res) => {
  const { id, status, admin_notes } = req.body;
  if (!id) return res.status(400).send('id required');

  const now = new Date().toISOString();
  db.get('SELECT * FROM applications WHERE id = ?', [id], (err, row) => {
    if (err) return res.status(500).send('DB error');
    if (!row) return res.status(404).send('Application not found');

    db.run('UPDATE applications SET status = ?, admin_notes = ?, updated_at = ? WHERE id = ?', [status, admin_notes, now, id], function (err2) {
      if (err2) return res.status(500).send('Update failed');
      sendEmail(row.email, 'Application Status Updated', `Your application (#${id}) status has been updated to: ${status}. Notes: ${admin_notes || 'None'}`).catch(console.error);
      res.send(`Application ${id} updated to ${status}. <a href=\"/admin\">Back to dashboard</a>`);
    });
  });
});

app.get('/admin/data', basicAuth, (req, res) => {
  db.all('SELECT * FROM applications ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    res.json(rows);
  });
});

app.get('/status', (req, res) => {
  const { email, id } = req.query;
  if (!email || !id) return res.status(400).json({ error: 'email and id are required' });
  db.get('SELECT id, status, admin_notes, updated_at FROM applications WHERE id = ? AND email = ?', [id, email], (err, row) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    if (!row) return res.status(404).json({ error: 'Application not found' });
    res.json(row);
  });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
