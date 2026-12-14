// 账号与会话：scrypt 密码哈希 + 随机 token（只存 sha256），Web 用 HttpOnly Cookie，客户端用 Bearer。
import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { id as newId, now, j } from '../db/index.js';
import { AppError, ERR, normalizeIndustries } from '@lj/shared';

const SESSION_DAYS = 30;
const sha = (s) => createHash('sha256').update(s).digest('hex');

export function hashPassword(pw) {
  const salt = randomBytes(16);
  const h = scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
export function verifyPassword(pw, stored) {
  const [alg, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const h = scryptSync(pw, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(hash, 'hex');
  return want.length === h.length && timingSafeEqual(want, h);
}

export function publicAccount(a) {
  if (!a) return null;
  const ind = j(a.industry, null);
  const industries = normalizeIndustries(Array.isArray(ind) ? ind : a.industry ? [a.industry] : []);
  const settings = j(a.settings, {});
  return { id: a.id, email: a.email, phone: a.phone, name: a.name, role: a.role, credits: Math.floor(a.credits), industries, about: settings.about || '', onboarded: !!settings.onboarded && industries.length > 0, settings, createdAt: a.created_at };
}

export function makeAuth(db, cfg, billing) {
  const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  const isPhone = (s) => /^1\d{10}$/.test(s);
  return {
    register({ login, password, name }) {
      login = String(login || '').trim().toLowerCase();
      if (!isEmail(login) && !isPhone(login)) throw new AppError(ERR.BAD_INPUT, '请输入有效的手机号或邮箱');
      if (String(password || '').length < 8) throw new AppError(ERR.BAD_INPUT, '密码至少 8 位');
      const field = isEmail(login) ? 'email' : 'phone';
      if (db.get(`SELECT id FROM accounts WHERE ${field}=?`, login)) throw new AppError(ERR.BAD_INPUT, '该账号已注册，请直接登录');
      const aid = newId('acc');
      const role = field === 'email' && cfg.adminEmails.includes(login) ? 'admin' : 'merchant';
      db.tx(() => {
        db.run(`INSERT INTO accounts(id,${field},name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,0,?)`, aid, login, name || login.replace(/@.*/, ''), hashPassword(password), role, now());
        if (cfg.signupBonus > 0) billing.grant(aid, cfg.signupBonus, '新用户体验积分');
      });
      return db.get('SELECT * FROM accounts WHERE id=?', aid);
    },
    login({ login, password }) {
      login = String(login || '').trim().toLowerCase();
      const a = db.get('SELECT * FROM accounts WHERE email=? OR phone=?', login, login);
      if (!a || !verifyPassword(String(password || ''), a.password_hash)) throw new AppError(ERR.BAD_INPUT, '账号或密码错误');
      if (a.disabled) throw new AppError(ERR.BAD_INPUT, '账号已停用，请联系管理员');
      return a;
    },
    createSession(accountId, kind = 'web') {
      const token = randomBytes(32).toString('base64url');
      const t = now();
      db.run('INSERT INTO sessions(token_hash,account_id,kind,created_at,expires_at,last_seen) VALUES(?,?,?,?,?,?)', sha(token), accountId, kind, t, t + SESSION_DAYS * 86400e3, t);
      return token;
    },
    destroySession(token) { if (token) db.run('DELETE FROM sessions WHERE token_hash=?', sha(token)); },
    resolve(token) {
      if (!token) return null;
      const s = db.get('SELECT * FROM sessions WHERE token_hash=?', sha(token));
      if (!s || s.expires_at < now()) return null;
      if (now() - (s.last_seen || 0) > 60e3) db.run('UPDATE sessions SET last_seen=? WHERE token_hash=?', now(), s.token_hash);
      const a = db.get('SELECT * FROM accounts WHERE id=?', s.account_id);
      if (!a || a.disabled) return null;
      return { account: a, kind: s.kind };
    },
    changePassword(accountId, oldPw, newPw) {
      const a = db.get('SELECT * FROM accounts WHERE id=?', accountId);
      if (!verifyPassword(oldPw, a.password_hash)) throw new AppError(ERR.BAD_INPUT, '原密码不正确');
      if (String(newPw || '').length < 8) throw new AppError(ERR.BAD_INPUT, '新密码至少 8 位');
      db.run('UPDATE accounts SET password_hash=? WHERE id=?', hashPassword(newPw), accountId);
    },
  };
}
