// A very small SMTP client: one message, plain or TLS connection, no attachments.
import net from 'node:net';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';

/** Quoted-printable, with lines of at most 76 characters. */
export function encode(text) {
  const bytes = [...Buffer.from(text.replace(/\r?\n/g, '\n'), 'utf8')];
  let line = '';
  const lines = [];
  bytes.forEach((b, i) => {
    if (b === 10) { lines.push(line); line = ''; return; }
    const atEnd = bytes[i + 1] === 10 || i === bytes.length - 1;
    const plain = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !atEnd);
    const piece = plain ? String.fromCharCode(b) : '=' + b.toString(16).toUpperCase().padStart(2, '0');
    if (line.length + piece.length > 75) { lines.push(line + '='); line = ''; }
    line += piece;
  });
  return [...lines, line].join('\r\n');
}

const decode = (text) => Buffer.from(text.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
const header = (text) => { const clean = text.replace(/[\r\n]+/g, ' '); return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean).toString('base64')}?=`; };

export function compose({ from, to, subject, text, html }) {
  const mark = 'part-' + randomUUID();
  const part = (type, body) => `--${mark}\r\nContent-Type: text/${type}; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${encode(body)}\r\n`;
  return [`From: ${header(from)}`, `To: ${header(to)}`, `Subject: ${header(subject)}`, `Message-ID: <${randomUUID()}@${from.split('@')[1]}>`, `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${mark}"`, '', part('plain', text) + part('html', html) + `--${mark}--`].join('\r\n');
}

/** Reads back a message made by compose(), to show it on the live page. */
export function read(raw) {
  const field = (name) => new RegExp(`^${name}: (.*)$`, 'm').exec(raw)?.[1].trim() || '';
  const subject = field('Subject').replace(/=\?UTF-8\?B\?(.*?)\?=/g, (_, b) => Buffer.from(b, 'base64').toString('utf8'));
  const body = /quoted-printable\r\n\r\n([^]*?)\r\n--part-/.exec(raw)?.[1] || '';
  return { from: field('From'), to: field('To'), subject, text: decode(body.replace(/^\.\./gm, '.')) };
}

export function send(server, message) {
  return new Promise((resolve, reject) => {
    const socket = (server.secure ? tls : net).connect({ host: server.host, port: server.port, servername: server.host });
    const address = (value) => (/<([^>]+)>/.exec(value)?.[1] || value).replace(/[\r\n<>\s]/g, '');
    const login = Buffer.from(`\0${server.user}\0${server.password}`).toString('base64');
    const steps = [['EHLO leadflow', 250], ...(server.user ? [[`AUTH PLAIN ${login}`, 235]] : []), [`MAIL FROM:<${address(message.from)}>`, 250], [`RCPT TO:<${address(message.to)}>`, 250],
      ['DATA', 354], [compose(message).replace(/^\./gm, '..') + '\r\n.', 250], ['QUIT', 221]];
    let expected = 220, buffer = '';
    const fail = (e) => { socket.destroy(); reject(e); };
    socket.setTimeout(10000, () => fail(new Error('mail server timed out')));
    socket.on('error', fail);
    socket.on('data', (chunk) => {
      buffer += chunk;
      const reply = /^(?:\d{3}-.*\r\n)*(\d{3}) .*\r\n/.exec(buffer);
      if (!reply) return;
      buffer = buffer.slice(reply[0].length);
      if (Number(reply[1]) !== expected) return fail(new Error('mail server said: ' + reply[0].trim()));
      const step = steps.shift();
      if (!step) { socket.end(); return resolve(); }
      expected = step[1];
      socket.write(step[0] + '\r\n');
    });
    socket.on('close', () => reject(new Error('mail server closed the connection')));
  });
}
