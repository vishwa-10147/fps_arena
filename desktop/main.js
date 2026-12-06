/* ============================================================================
 * ARENA FPS — desktop app (Windows / macOS) via Electron
 * Runs the same game server in-process and shows the same web client in a window.
 * Friends join with the invite link: in this app (paste it in the menu) or in any browser.
 * ==========================================================================*/
'use strict';

const { app, BrowserWindow, Menu, dialog, clipboard, shell } = require('electron');
const net = require('net');

// macOS apps start with a bare PATH; Homebrew's cloudflared lives here
if (process.platform === 'darwin') process.env.PATH += ':/opt/homebrew/bin:/usr/local/bin';

// port 3000 if free (same as the browser version), otherwise any free port
function freePort(want) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => { const s2 = net.createServer().listen(0, () => { const p = s2.address().port; s2.close(() => resolve(p)); }); });
    s.listen(want, () => s.close(() => resolve(want)));
  });
}

let win = null, game = null, home = '';

function goHome() { if (win) win.loadURL(home); }

// starts a Cloudflare quick tunnel; tells the player the link or how to install cloudflared
async function goOnline() {
  game.startTunnel();
  for (let i = 0; i < 40 && !game.onlineUrl(); i++) await new Promise((r) => setTimeout(r, 500));
  const url = game.onlineUrl();
  if (url) {
    clipboard.writeText(url);
    dialog.showMessageBox(win, { type: 'info', title: 'You are online', message: 'Invite link copied:\n' + url,
      detail: 'Send it to friends. They paste it in the app menu (Join with invite link) or open it in a browser. ' +
        'Create a room and the lobby\'s "Copy invite link" adds the room code.' });
    goHome(); // reload so the menu and lobby show the public link
  } else {
    const how = process.platform === 'darwin' ? 'brew install cloudflared' : 'winget install --id Cloudflare.cloudflared';
    dialog.showMessageBox(win, { type: 'warning', title: 'Could not go online',
      message: 'Playing with friends outside your Wi-Fi needs Cloudflare\'s free tunnel tool.',
      detail: 'Install it once with:\n  ' + how + '\nthen restart the game and try again. Friends on your Wi-Fi can join without it.' });
  }
}

function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'Game', submenu: [
      { label: 'Home (my server)', accelerator: process.platform === 'darwin' ? 'Cmd+Shift+H' : 'Ctrl+H', click: goHome }, // Cmd+H is Hide on macOS
      { label: 'Go online (invite friends anywhere)', click: goOnline },
      { type: 'separator' },
      { role: 'togglefullscreen' },
      { role: 'reload' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'quit' },
    ] },
    { role: 'editMenu' }, // copy/paste in the name, code and chat fields
  ]));
}

app.whenReady().then(async () => {
  process.env.PORT = String(await freePort(3000));
  game = require('../server.js');
  if (!game.server.listening) await new Promise((r) => game.server.once('listening', r));
  home = 'http://localhost:' + process.env.PORT;

  buildMenu();
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 800, minHeight: 500,
    title: 'Arena FPS', backgroundColor: '#11161c', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // only game pages (http/https) load in the window; anything else opens in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!/^https?:/.test(url)) e.preventDefault(); });
  win.loadURL(home);
});

app.on('before-quit', () => game && game.stopTunnel());
app.on('window-all-closed', () => app.quit());
