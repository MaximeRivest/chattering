'use strict';
// The environment that makes `home` the home folder of a process started by
// a test, on every system: HOME for Unix, USERPROFILE for Windows (where
// Node's os.homedir() reads it and ignores HOME), and Windows' per-user
// application folders inside it, so nothing reaches the real profile.
const path = require('node:path');
function homeEnv(home) {
  return { HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    // The XDG folders too: programs that follow them before HOME (Muse
    // Code's sessions, for one) would otherwise read the machine's, which
    // this shell sets on NixOS and other desktops.
    XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.local', 'state'),
    // The FunctAI call log Chattering's AI programs write to (design/74). The
    // default follows XDG_DATA_HOME, which a test inherits from the machine.
    FUNCTAI_LOG_CALLS: path.join(home, 'functai', 'calls'),
    // Clear any inherited Chattering directory/mode overrides so an isolated test
    // server can never open the live host's production data or v2-notebook.db.
    CHATTERING_DATA_DIR: '', CHATTERING_CONFIG_DIR: '', CHATTERING_CACHE_DIR: '',
    CHATTERING_NOTES_DIR: '', CHATTERING_HUB_DIR: '', CHATTERING_UNPRIVILEGED_HUB: '',
    CHATTERING_V2_DB: '', CHATTERING_HOSTED_APP: '' };
}
// What any program needs to start on this system, for tests that give a
// child an otherwise minimal environment: nothing on Unix; on Windows the
// system folder, temp folder, and executable extensions.
function systemEnv() {
  if (process.platform !== 'win32') return {};
  const out = {};
  for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec', 'COMSPEC', 'SystemDrive', 'ProgramFiles', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'])
    if (process.env[k] !== undefined) out[k] = process.env[k];
  return out;
}
// Where a server started with homeEnv(home) keeps its config or data folder:
// the same rule it uses (platform.appDirs). Folders a test created before
// starting it (the Linux names) are where it looks; otherwise this system's.
function appDir(home, kind) { return require('../../platform.js').appDirs(homeEnv(home), home)[kind]; }
module.exports = { homeEnv, systemEnv, appDir };
