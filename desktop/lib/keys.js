// Sends Ctrl+C / Ctrl+V / Ctrl+Z to whatever app has focus, with no native modules.
// Windows keeps ONE hidden PowerShell alive so each keystroke costs milliseconds, not a process launch.
const { spawn, spawnSync } = require('child_process');
let ps = null;

function ensurePs() {
  if (ps && !ps.killed) return ps;
  ps = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
    '$w = New-Object -ComObject WScript.Shell; while (($l = [Console]::In.ReadLine()) -ne $null) { $w.SendKeys($l) }',
  ], { windowsHide: true });
  ps.on('exit', () => { ps = null; });
  ps.stdin.on('error', () => {});
  return ps;
}

let linuxOk = null;
function linuxAutomation() {
  if (linuxOk !== null) return linuxOk;
  const wayland = (process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland';
  let has = false;
  try { has = spawnSync('xdotool', ['version'], { stdio: 'ignore' }).status === 0; } catch {}
  linuxOk = has && !wayland; // xdotool cannot drive native Wayland windows
  return linuxOk;
}

// False means the app cannot press Ctrl+C / Ctrl+V for the user (it falls back to the clipboard).
function canAutomate() {
  if (process.platform === 'win32' || process.platform === 'darwin') return true;
  if (process.platform === 'linux') return linuxAutomation();
  return false;
}

function warm() { if (process.platform === 'win32') ensurePs(); }

const KEY = { copy: 'c', paste: 'v', undo: 'z' }; // combo name -> the letter pressed with Ctrl (Cmd on macOS)

function send(combo) {
  const k = KEY[combo];
  if (!k) return false;
  if (process.platform === 'win32') {
    ensurePs().stdin.write(`^${k}\n`);
    return true;
  }
  if (process.platform === 'darwin') {
    spawn('osascript', ['-e', `tell application "System Events" to keystroke "${k}" using command down`]);
    return true;
  }
  if (process.platform === 'linux' && linuxAutomation()) {
    // --clearmodifiers releases the shortcut keys still held down, so no delay trick is needed.
    spawn('xdotool', ['key', '--clearmodifiers', `ctrl+${k}`], { stdio: 'ignore' });
    return true;
  }
  return false;
}

function dispose() { if (ps) { ps.kill(); ps = null; } }

module.exports = { warm, send, dispose, canAutomate };
