// Backend arvirmdn.botv0.1
// POST /jadibot  {"number":"628..."}  ->  {"code":"ABCD-1234"}
// Setiap nomor yang tertaut jadi satu sesi Baileys. Bot membalas perintah: menu

import express from 'express'
import cors from 'cors'
import pino from 'pino'
import fs from 'node:fs'
import path from 'node:path'
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys'

const PORT = process.env.PORT || 3000
const SESSIONS_DIR = process.env.SESSIONS_DIR || './sessions' // di Railway: arahkan ke Volume, mis. /data/sessions
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 10)
const ORIGINS = (process.env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean)
const PAIR_TTL_MS = 3 * 60 * 1000 // batas waktu memasukkan kode di WhatsApp
const logger = pino({ level: 'silent' })

const MENU = [
  '*arvirmdn.botv0.1*',
  '',
  'Menu:',
  '• menu — tampilkan menu ini',
  '',
  'Fitur lain menyusul.',
].join('\n')

/** nomor -> { sock, status: 'connecting' | 'open', pairTimer } */
const sessions = new Map()
const busy = new Set()

const isRegistered = (e) => Boolean(e?.sock?.authState?.creds?.registered)

function stop(number, wipe) {
  const e = sessions.get(number)
  sessions.delete(number)
  if (e) {
    clearTimeout(e.pairTimer)
    try { e.sock.ev.removeAllListeners() } catch {}
    try { e.sock.end(undefined) } catch {}
  }
  if (wipe) fs.rmSync(path.join(SESSIONS_DIR, number), { recursive: true, force: true })
}

async function startSession(number, wantCode = false) {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(SESSIONS_DIR, number))
  const { version } = await fetchLatestBaileysVersion().catch(() => ({}))
  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
  })
  const entry = { sock, status: 'connecting', pairTimer: null }
  sessions.set(number, entry)
  sock.ev.on('creds.update', saveCreds)

  let resolveCode, rejectCode
  const codePromise = wantCode
    ? new Promise((res, rej) => { resolveCode = res; rejectCode = rej })
    : null
  codePromise?.catch(() => {})
  let asked = false

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u

    // qr muncul = socket siap, saatnya minta kode pairing
    if (qr && wantCode && !asked && !state.creds.registered) {
      asked = true
      try {
        const raw = await sock.requestPairingCode(number)
        resolveCode(raw.match(/.{1,4}/g).join('-'))
        entry.pairTimer = setTimeout(() => {
          if (entry.status !== 'open' && !isRegistered(entry)) stop(number, true)
        }, PAIR_TTL_MS)
      } catch (err) {
        console.error('[pairing]', number, err.message)
        rejectCode(err)
      }
    }

    if (connection === 'open') {
      entry.status = 'open'
      clearTimeout(entry.pairTimer)
      console.log('[open]', number)
    }

    if (connection === 'close') {
      if (sessions.get(number) !== entry) return
      const code = lastDisconnect?.error?.output?.statusCode
      if ([DisconnectReason.loggedOut, DisconnectReason.forbidden, DisconnectReason.badSession].includes(code)) {
        console.log('[logout]', number, code)
        rejectCode?.(new Error('Sesi ditolak WhatsApp.'))
        return stop(number, true)
      }
      if (code === DisconnectReason.connectionReplaced) return stop(number, false)
      if (state.creds.registered) {
        // termasuk restartRequired setelah pairing berhasil
        stop(number, false)
        setTimeout(() => startSession(number).catch((e) => console.error('[reconnect]', number, e.message)), 2500)
        return
      }
      rejectCode?.(new Error('Koneksi ke WhatsApp terputus.'))
      stop(number, true)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid
        if (!msg.message || !jid || jid === 'status@broadcast') continue
        const m = msg.message
        const text = (
          m.conversation || m.extendedTextMessage?.text ||
          m.imageMessage?.caption || m.videoMessage?.caption || ''
        ).trim()
        if (/^[.\/!#]?menu$/i.test(text)) {
          await sock.sendMessage(jid, { text: MENU }, { quoted: msg })
        }
      } catch (e) {
        console.error('[pesan]', number, e.message)
      }
    }
  })

  return codePromise
}

/* ───────────── batas permintaan per IP ───────────── */
const hits = new Map()
function limited(ip) {
  const now = Date.now()
  const arr = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000)
  arr.push(now)
  hits.set(ip, arr)
  return arr.length > 5
}
setInterval(() => {
  const now = Date.now()
  for (const [ip, arr] of hits) {
    if (arr.every((t) => now - t >= 10 * 60 * 1000)) hits.delete(ip)
  }
}, 10 * 60 * 1000).unref()

/* ───────────── server ───────────── */
const app = express()
app.set('trust proxy', 1)
app.use(cors({ origin: ORIGINS.length ? ORIGINS : true }))
app.use(express.json({ limit: '1kb' }))

app.get('/', (_req, res) => res.json({ ok: true, sessions: sessions.size }))

app.post('/jadibot', async (req, res) => {
  let number = String(req.body?.number ?? '').replace(/\D/g, '')
  if (number.startsWith('0')) number = '62' + number.slice(1)
  if (!/^\d{10,15}$/.test(number)) return res.status(400).json({ error: 'Nomor tidak valid.' })
  if (limited(req.ip)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' })
  if (busy.has(number)) return res.status(429).json({ error: 'Permintaan untuk nomor ini sedang diproses.' })

  const existing = sessions.get(number)
  if (isRegistered(existing)) return res.status(409).json({ error: 'Nomor ini sudah jadi bot.' })
  if (!existing && sessions.size >= MAX_SESSIONS) {
    return res.status(503).json({ error: 'Kuota bot sedang penuh. Coba lagi nanti.' })
  }

  busy.add(number)
  try {
    if (existing) stop(number, true) // pairing lama yang belum selesai dibatalkan
    const codePromise = await startSession(number, true)
    const code = await Promise.race([
      codePromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 30000)),
    ])
    return res.json({ code })
  } catch (e) {
    console.error('[jadibot]', number, e.message)
    if (!isRegistered(sessions.get(number))) stop(number, true)
    const msg = e.message === 'timeout' ? 'Waktu habis. Coba lagi.' : 'Gagal membuat kode. Coba lagi.'
    return res.status(502).json({ error: msg })
  } finally {
    busy.delete(number)
  }
})

/* ───────────── pulihkan sesi saat server hidup ───────────── */
async function restoreAll() {
  if (!fs.existsSync(SESSIONS_DIR)) return
  for (const n of fs.readdirSync(SESSIONS_DIR)) {
    if (!/^\d{10,15}$/.test(n)) continue
    let ok = false
    try {
      ok = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, n, 'creds.json'), 'utf8')).registered === true
    } catch {}
    if (!ok) { fs.rmSync(path.join(SESSIONS_DIR, n), { recursive: true, force: true }); continue }
    try { await startSession(n) } catch (e) { console.error('[restore]', n, e.message) }
    await new Promise((r) => setTimeout(r, 1500))
  }
}

process.on('unhandledRejection', (e) => console.error('[unhandled]', e))
app.listen(PORT, '0.0.0.0', () => {
  console.log('Backend jalan di port', PORT)
  restoreAll()
})
