// 独立进程的测试服务端:readback 校验用 execFileSync 调 curl,若服务端与测试同进程,
// 阻塞式 child_process 会把事件循环钉死导致 curl 永远等不到响应(2026-12-05 实测死锁)。
// 协议:监听随机端口,stdout 打印 `READY <port>`。
//   GET /data/<seed>/<size>?ignore=1  → 可选忽略 Range(模拟七牛冷资源 200 整包)
import http from 'node:http';
import { createHash } from 'node:crypto';

const cache = new Map();
const md5 = (buf) => createHash('md5').update(buf).digest('base64');

function payload(seed, size) {
  const key = `${seed}:${size}`;
  if (!cache.has(key)) {
    const buf = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1) buf[i] = (i * 31 + seed) % 251;
    cache.set(key, buf);
  }
  return cache.get(key);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.on('error', () => {});
  if (url.pathname.startsWith('/files/')) {
    const data = payload(11, 1024);
    res.writeHead(200, { 'Content-Length': String(data.length), 'Content-Type': 'application/octet-stream' });
    res.end(req.method === 'HEAD' ? undefined : data);
    return;
  }
  const m = /^\/data\/(\d+)\/(\d+)$/.exec(url.pathname);
  if (!m) { res.writeHead(404, { 'Content-Length': '0' }); res.end(); return; }
  const data = payload(Number(m[1]), Number(m[2]));
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Length': String(data.length), 'Content-Type': 'application/octet-stream' });
    res.end();
    return;
  }
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
  if (url.searchParams.get('ignore') === '1' || !range) {
    const heads = { 'Content-Length': String(data.length), 'Content-Type': 'application/octet-stream' };
    const md5Mode = url.searchParams.get('md5');
    if (md5Mode === 'ok') heads['Content-MD5'] = md5(data);
    if (md5Mode === 'bad') heads['Content-MD5'] = md5(Buffer.from('not-the-same-bytes'));
    res.writeHead(200, heads);
    res.end(data);
    return;
  }
  const start = Number(range[1]);
  const end = Math.min(Number(range[2]), data.length - 1);
  const chunk = data.subarray(start, end + 1);
  res.writeHead(206, {
    'Content-Length': String(chunk.length),
    'Content-Range': `bytes ${start}-${end}/${data.length}`,
    'Content-Type': 'application/octet-stream',
  });
  res.end(chunk);
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`READY ${server.address().port}\n`);
});
