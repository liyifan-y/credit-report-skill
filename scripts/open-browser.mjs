import { spawn } from 'node:child_process';

const url = process.argv[2] || '';
if (!/^https?:\/\//i.test(url)) {
  console.error('用法：node open-browser.mjs <http://127.0.0.1:port/>');
  process.exit(1);
}

function tryLaunch(cmd, args) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, detail = '') => { if (settled) return; settled = true; resolve({ ok, detail }); };
    let child;
    try {
      child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch (e) {
      return finish(false, e.message);
    }
    child.once('error', (e) => finish(false, e.message));
    child.once('spawn', () => {
      try { child.unref(); } catch { /* ignore */ }
      setTimeout(() => finish(true), 400);
    });
  });
}

const candidates = process.platform === 'win32'
  ? [
      ['cmd.exe', ['/c', 'start', '', url]],
      ['explorer.exe', [url]],
      ['rundll32.exe', ['url.dll,FileProtocolHandler', url]],
    ]
  : process.platform === 'darwin'
    ? [['open', [url]]]
    : [['xdg-open', [url]], ['gio', ['open', url]], ['sensible-browser', [url]]];

let opened = '';
for (const [cmd, args] of candidates) {
  const r = await tryLaunch(cmd, args);
  if (r.ok) { opened = cmd; break; }
}
if (opened) {
  console.log(`OPENED=${opened}`);
  console.log(`URL=${url}`);
} else {
  console.log('OPENED=manual');
  console.log(`URL=${url}`);
  console.log('未能自动调用浏览器，请手动复制上面的网址在浏览器中打开。');
}
