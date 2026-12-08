#!/usr/bin/env node
/**
 * ELGS Keep-Alive Script
 * Prevents Supabase PostgreSQL (7-day idle pause) and Upstash Redis (14-day idle archive/pause)
 * from being paused due to inactivity.
 *
 * Usage:
 *   node scripts/keep-alive.mjs
 *   pnpm run keep-alive
 *
 * Environment variables:
 *   DATABASE_URL              - Supabase PostgreSQL connection string
 *   REDIS_URL                 - Upstash/Redis URL (rediss:// or redis://)
 *   UPSTASH_REDIS_REST_URL    - Optional Upstash REST URL fallback
 *   UPSTASH_REDIS_REST_TOKEN  - Optional Upstash REST Token fallback
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function loadPgClient() {
  const candidates = [
    path.join(ROOT_DIR, 'package.json'),
    path.join(ROOT_DIR, 'frontend', 'package.json'),
  ];
  for (const pkgPath of candidates) {
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      const pg = req('pg');
      if (pg?.Client) return pg.Client;
    } catch {
      // try next candidate
    }
  }
  throw new Error('Package "pg" not found. Run `pnpm install` first.');
}

const Client = loadPgClient();

function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;

  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function sanitizeRedisUrl(rawUrl) {
  return rawUrl.trim().replace(/@https?:\/\//i, '@');
}

function encodeRespCommand(...args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const str = String(arg);
    out += `$${Buffer.byteLength(str, 'utf8')}\r\n${str}\r\n`;
  }
  return out;
}

function sendRedisCommands(redisUrl, commands, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(sanitizeRedisUrl(redisUrl));
    } catch (err) {
      return reject(new Error(`Invalid REDIS_URL format: ${err.message}`));
    }

    const useTls = parsed.protocol === 'rediss:';
    const host = parsed.hostname;
    const port = Number(parsed.port) || 6379;
    const username = parsed.username ? decodeURIComponent(parsed.username) : '';
    const password = parsed.password ? decodeURIComponent(parsed.password) : '';

    const queue = [];
    if (password) {
      if (username && username !== 'default') {
        queue.push(['AUTH', username, password]);
      } else if (username === 'default') {
        queue.push(['AUTH', 'default', password]);
      } else {
        queue.push(['AUTH', password]);
      }
    }
    queue.push(...commands);

    const socket = useTls
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.connect({ host, port });

    let settled = false;
    let buffer = '';
    let step = 0;
    const replies = [];

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        socket.end();
        resolve(result);
      }
    };

    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => finish(new Error(`Redis connection timed out after ${timeoutMs}ms`)));
    socket.on('error', (err) => finish(err));

    const sendNext = () => {
      if (step >= queue.length) {
        try {
          socket.write(encodeRespCommand('QUIT'));
        } catch {
          // ignore
        }
        return finish(null, replies);
      }
      socket.write(encodeRespCommand(...queue[step]));
    };

    const onConnect = () => sendNext();
    socket.on(useTls ? 'secureConnect' : 'connect', onConnect);

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n')) {
        const idx = buffer.indexOf('\r\n');
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (line.startsWith('-')) {
          return finish(new Error(`Redis error on ${queue[step]?.[0]}: ${line.slice(1)}`));
        }

        replies.push({ command: queue[step]?.[0], reply: line });
        step += 1;
        sendNext();
        if (settled) break;
      }
    });
  });
}

async function pingSupabase(databaseUrl) {
  const start = Date.now();
  const isLocal = /localhost|127\.0\.0\.1/.test(databaseUrl);
  const client = new Client({
    connectionString: databaseUrl,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    query_timeout: 10000,
  });

  await client.connect();
  try {
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS public._elgs_keepalive (
          id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          last_ping TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          ping_count BIGINT NOT NULL DEFAULT 1
        )
      `);
      const res = await client.query(`
        INSERT INTO public._elgs_keepalive (id, last_ping, ping_count)
        VALUES (1, NOW(), 1)
        ON CONFLICT (id) DO UPDATE
          SET last_ping = EXCLUDED.last_ping,
              ping_count = public._elgs_keepalive.ping_count + 1
        RETURNING last_ping, ping_count
      `);
      return {
        status: 'ok',
        mode: 'heartbeat-upsert',
        last_ping: res.rows[0]?.last_ping,
        ping_count: Number(res.rows[0]?.ping_count ?? 1),
        latency_ms: Date.now() - start,
      };
    } catch {
      const res = await client.query('SELECT NOW() AS last_ping');
      return {
        status: 'ok',
        mode: 'select-now-fallback',
        last_ping: res.rows[0]?.last_ping,
        latency_ms: Date.now() - start,
      };
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function pingRedis() {
  const start = Date.now();
  const nowIso = new Date().toISOString();
  const ttlSeconds = 60 * 60 * 24 * 7; // 7 days

  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  const redisUrl = process.env.REDIS_URL?.trim();

  if (restUrl && restToken) {
    const endpoint = `${restUrl.replace(/\/$/, '')}/pipeline`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${restToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['PING'],
        ['SET', 'elgs:keepalive', nowIso, 'EX', String(ttlSeconds)],
      ]),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Upstash REST returned HTTP ${response.status}: ${text}`);
    }

    const payload = await response.json();
    return {
      status: 'ok',
      mode: 'upstash-rest',
      replies: payload,
      timestamp: nowIso,
      latency_ms: Date.now() - start,
    };
  }

  if (redisUrl) {
    const replies = await sendRedisCommands(redisUrl, [
      ['PING'],
      ['SET', 'elgs:keepalive', nowIso, 'EX', String(ttlSeconds)],
    ]);
    return {
      status: 'ok',
      mode: 'redis-tcp-tls',
      replies: replies.filter((r) => r.command !== 'AUTH'),
      timestamp: nowIso,
      latency_ms: Date.now() - start,
    };
  }

  return { status: 'skipped', reason: 'REDIS_URL or UPSTASH_REDIS_REST_* not configured' };
}

async function main() {
  loadDotEnv();

  const summary = {
    timestamp: new Date().toISOString(),
    supabase: null,
    redis: null,
  };

  let hasError = false;

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    try {
      summary.supabase = await pingSupabase(databaseUrl);
      console.log('✅ Supabase keep-alive OK:', JSON.stringify(summary.supabase));
    } catch (err) {
      hasError = true;
      summary.supabase = { status: 'error', message: err.message };
      console.error('❌ Supabase keep-alive FAILED:', err.message);
    }
  } else {
    summary.supabase = { status: 'skipped', reason: 'DATABASE_URL not configured' };
    console.warn('⚠️  Supabase skipped: DATABASE_URL not set');
  }

  try {
    summary.redis = await pingRedis();
    if (summary.redis.status === 'ok') {
      console.log('✅ Redis keep-alive OK:', JSON.stringify(summary.redis));
    } else {
      console.warn('⚠️  Redis skipped:', summary.redis.reason);
    }
  } catch (err) {
    hasError = true;
    summary.redis = { status: 'error', message: err.message };
    console.error('❌ Redis keep-alive FAILED:', err.message);
  }

  if (
    summary.supabase?.status === 'skipped' &&
    summary.redis?.status === 'skipped'
  ) {
    console.error('❌ Neither DATABASE_URL nor REDIS_URL is configured.');
    process.exit(1);
  }

  if (hasError) {
    process.exit(1);
  }
}

main();
