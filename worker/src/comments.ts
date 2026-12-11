/**
 * 방문자 댓글 API (D1)
 *   GET  /api/comments?offset=0      댓글 목록 (최상위 20개 + 해당 답글)
 *   POST /api/comments               댓글/답글 작성
 *   POST /api/comments/:id/vote      추천(1) / 비추천(-1), 댓글당 1회
 *
 * 내용은 원문 그대로 저장하고, 화면에서는 textContent 로만 출력합니다(XSS 방지).
 * IP 는 저장하지 않고 salt 를 섞은 해시만 저장합니다.
 * 관리자 숨김: UPDATE comments SET status = 'hidden' WHERE id = ?;
 */

export interface CommentEnv {
    DB: D1Database;
    COMMENT_SALT?: string;
    SERVER_HMAC_SECRET?: string;
}

const PAGE_SIZE = 20;
const NICK_MIN = 2;
const NICK_MAX = 12;
const CONTENT_MIN = 2;
const CONTENT_MAX = 300;
const POST_INTERVAL_MS = 30_000;          // 연속 작성 간격
const WINDOW_MS = 10 * 60_000;            // 10분
const WINDOW_LIMIT = 5;                   // 10분당 최대 작성 수
const DUPLICATE_MS = 24 * 60 * 60_000;    // 같은 내용 재작성 제한

const ALLOWED_HOSTS = ['loddo.co', 'www.loddo.co', 'localhost', '127.0.0.1'];
const LINK_PATTERN = /(https?:\/\/|www\.|[a-z0-9-]+\.(com|net|org|co|kr|io|me|xyz|top|shop|site|info|biz)(?![a-z]))/i;
const RESERVED_NICK = /(운영자|관리자|admin)/i;

// 숨김 처리된 댓글과 그 답글은 노출하지 않습니다.
const VISIBLE = `c.status = 'visible' AND (c.parent_id IS NULL OR EXISTS
    (SELECT 1 FROM comments p WHERE p.id = c.parent_id AND p.status = 'visible'))`;
const COLUMNS = `c.id, c.parent_id AS parentId, c.nick, c.content, c.up, c.down, c.created_at AS createdAt`;

function json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
}

function fail(status: number, message: string): Response {
    return json({ error: message }, status);
}

async function visitorHash(request: Request, env: CommentEnv): Promise<string> {
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const salt = env.COMMENT_SALT || env.SERVER_HMAC_SECRET || 'loddo-comments';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}:${ip}`));
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// 다른 사이트에서 방문자 브라우저를 이용해 글을 올리는 것을 차단
function originAllowed(request: Request): boolean {
    const origin = request.headers.get('Origin');
    if (!origin) return true;
    try {
        return ALLOWED_HOSTS.includes(new URL(origin).hostname);
    } catch {
        return false;
    }
}

function clean(value: unknown, multiline: boolean): string {
    if (typeof value !== 'string') return '';
    let text = value.replace(/\r\n?/g, '\n')
        // 제어문자, 폭 없는 문자, 방향 전환 문자 제거
        .replace(/[\u0000-\u0009\u000B-\u001F\u007F​-‏‪-‮⁠-⁩﻿]/g, '');
    text = multiline ? text.replace(/\n{3,}/g, '\n\n') : text.replace(/\s+/g, ' ');
    return text.trim();
}

function maskNick(nick: string): string {
    const chars = [...nick];
    return chars[0] + '*'.repeat(chars.length - 1);
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
    const raw = await request.text();
    if (raw.length > 4000) return null;
    try {
        const body = JSON.parse(raw);
        return body && typeof body === 'object' ? body : null;
    } catch {
        return null;
    }
}

async function listComments(url: URL, env: CommentEnv): Promise<Response> {
    const offset = Math.max(0, Math.min(100_000, Math.floor(Number(url.searchParams.get('offset')) || 0)));
    const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM comments c WHERE ${VISIBLE}`).first<{ n: number }>();
    const roots = await env.DB.prepare(
        `SELECT ${COLUMNS} FROM comments c WHERE ${VISIBLE} AND c.parent_id IS NULL
         ORDER BY c.id DESC LIMIT ? OFFSET ?`
    ).bind(PAGE_SIZE + 1, offset).all<{ id: number }>();

    const page = roots.results.slice(0, PAGE_SIZE);
    let replies: unknown[] = [];
    if (page.length) {
        const marks = page.map(() => '?').join(',');
        const found = await env.DB.prepare(
            `SELECT ${COLUMNS} FROM comments c WHERE c.status = 'visible' AND c.parent_id IN (${marks}) ORDER BY c.id ASC`
        ).bind(...page.map(r => r.id)).all();
        replies = found.results;
    }

    return json({
        total: total?.n ?? 0,
        comments: page,
        replies,
        nextOffset: roots.results.length > PAGE_SIZE ? offset + PAGE_SIZE : null,
    });
}

async function createComment(request: Request, env: CommentEnv): Promise<Response> {
    const body = await readBody(request);
    if (!body) return fail(400, '요청 형식이 올바르지 않습니다.');
    if (body.website) return fail(400, '등록할 수 없습니다.'); // 허니팟: 사람에게는 보이지 않는 칸

    let nick = clean(body.nick, false);
    const content = clean(body.content, true);
    const nickLength = [...nick].length;
    const contentLength = [...content].length;

    if (nickLength < NICK_MIN || nickLength > NICK_MAX) return fail(400, `닉네임은 ${NICK_MIN}~${NICK_MAX}자로 입력해 주세요.`);
    if (contentLength < CONTENT_MIN || contentLength > CONTENT_MAX) return fail(400, `내용은 ${CONTENT_MIN}~${CONTENT_MAX}자로 입력해 주세요.`);
    if (RESERVED_NICK.test(nick)) return fail(400, '사용할 수 없는 닉네임입니다.');
    if (LINK_PATTERN.test(nick) || LINK_PATTERN.test(content)) return fail(400, '링크나 웹 주소는 등록할 수 없습니다.');
    if (/(.)\1{14,}/u.test(content)) return fail(400, '같은 문자를 과도하게 반복할 수 없습니다.');
    if (body.mask) nick = maskNick(nick);

    let parentId: number | null = null;
    if (body.parentId !== undefined && body.parentId !== null) {
        const parent = await env.DB.prepare(
            `SELECT c.id, c.parent_id AS parentId FROM comments c WHERE c.id = ? AND ${VISIBLE}`
        ).bind(Number(body.parentId) || 0).first<{ id: number; parentId: number | null }>();
        if (!parent) return fail(404, '답글을 달 댓글을 찾을 수 없습니다.');
        parentId = parent.parentId ?? parent.id; // 답글은 한 단계만
    }

    const visitor = await visitorHash(request, env);
    const now = Date.now();

    // 도배 검사와 저장을 한 문장으로 처리해 동시 요청이 제한을 넘지 못하게 합니다.
    const inserted = await env.DB.prepare(
        `INSERT INTO comments (parent_id, nick, content, visitor_hash, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5
         WHERE NOT EXISTS (SELECT 1 FROM comments WHERE visitor_hash = ?4 AND created_at > ?6)
           AND (SELECT COUNT(*) FROM comments WHERE visitor_hash = ?4 AND created_at > ?7) < ?8
           AND NOT EXISTS (SELECT 1 FROM comments WHERE visitor_hash = ?4 AND content = ?3 AND created_at > ?9)`
    ).bind(parentId, nick, content, visitor, now,
        now - POST_INTERVAL_MS, now - WINDOW_MS, WINDOW_LIMIT, now - DUPLICATE_MS).run();

    if (!inserted.meta.changes) {
        return fail(429, '잠시 후 다시 작성해 주세요. (30초 간격, 10분에 5개까지, 같은 내용 반복 불가)');
    }
    return json({ ok: true, id: inserted.meta.last_row_id }, 201);
}

async function voteComment(request: Request, env: CommentEnv, id: number): Promise<Response> {
    const body = await readBody(request);
    const value = body?.value;
    if (value !== 1 && value !== -1) return fail(400, '추천 또는 비추천만 선택할 수 있습니다.');

    const target = await env.DB.prepare(`SELECT c.id FROM comments c WHERE c.id = ? AND ${VISIBLE}`).bind(id).first();
    if (!target) return fail(404, '댓글을 찾을 수 없습니다.');

    const visitor = await visitorHash(request, env);
    const vote = await env.DB.prepare(
        'INSERT OR IGNORE INTO comment_votes (comment_id, visitor_hash, value) VALUES (?, ?, ?)'
    ).bind(id, visitor, value).run();
    if (!vote.meta.changes) return fail(409, '이미 참여한 댓글입니다.');

    await env.DB.prepare(
        `UPDATE comments SET
           up = (SELECT COUNT(*) FROM comment_votes WHERE comment_id = ?1 AND value = 1),
           down = (SELECT COUNT(*) FROM comment_votes WHERE comment_id = ?1 AND value = -1)
         WHERE id = ?1`
    ).bind(id).run();
    const counts = await env.DB.prepare('SELECT up, down FROM comments WHERE id = ?').bind(id).first();
    return json(counts);
}

export async function handleComments(request: Request, env: CommentEnv): Promise<Response> {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/comments(?:\/(\d+)\/vote)?\/?$/);
    if (!match) return fail(404, 'NOT_FOUND');

    try {
        const voteId = match[1];
        if (request.method === 'GET' && !voteId) return await listComments(url, env);
        if (request.method === 'POST') {
            if (!originAllowed(request)) return fail(403, '허용되지 않은 요청입니다.');
            return voteId ? await voteComment(request, env, Number(voteId)) : await createComment(request, env);
        }
        return fail(405, '지원하지 않는 요청입니다.');
    } catch (err) {
        console.error('comments error', err);
        return fail(500, '일시적인 오류가 발생했습니다.');
    }
}
